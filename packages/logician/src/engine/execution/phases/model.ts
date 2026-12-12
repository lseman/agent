import type { AgentMessage, Message } from "../../contracts/messages.ts";
import { checkBudget } from "../../policy/exit-path.ts";
import { convertToLlm as defaultConvertToLlm } from "../../providers/messages.ts";

import { runCancellableHook } from "../hooks.ts";
import { emitMessagePair } from "../messages.ts";

import { processProviderResponse } from "../provider/response.ts";

import { requestAssistantTurn } from "../provider/turn.ts";
import {
	budgetExhaustedOutcome,
	checkRunAbort,
	recordBudgetExhaustion,
} from "./outcomes.ts";
import { isSteeringInterrupt, STEERING_INTERRUPT_SUMMARY } from "./steering.ts";
import { intervene } from "./support.ts";
import {
	CONTINUE,
	type PhaseOutcome,
	REENTER,
	type TurnContext,
} from "./types.ts";

/**
 * Strategy-change nudge injected on the first text-stagnation hit. The run
 * gets one bounded recovery turn; a second hit blocks (see the phases below).
 */
export function formatStagnationNudge(hit: string): string {
	return (
		"[stagnation-nudge] The harness detected that your last response repeats " +
		`prior content without new progress (${hit}). Do not restate the same ` +
		"analysis. Change strategy and take a concrete next step: run a tool, " +
		"make an edit, or state a decision and proceed. If the task is already " +
		"complete, say so in one explicit sentence."
	);
}

/**
 * Soft tool requirement: inject reminders for a newly activated requirement,
 * then let the host set a soft requirement or hard tool choice for this turn.
 * The manager tracks the active requirement and injects reminders on
 * activation.
 */
export async function applySoftToolRequirements(
	ctx: TurnContext,
): Promise<PhaseOutcome> {
	const toolNames = ctx.registry.list().map(t => t.name);
	const toolChoice = ctx.config.hooks?.getToolChoice
		? await runCancellableHook(
				"get tool choice",
				ctx.config.signal,
				hookSignal =>
					ctx.config.hooks?.getToolChoice?.(
						{
							messages: ctx.messages as Message[],
							iteration: ctx.iteration,
							availableTools: toolNames,
						},
						hookSignal,
					),
			)
		: undefined;
	const abort = await checkRunAbort(ctx);
	if (abort.kind !== "continue") return abort;
	if (toolChoice && "hard" in toolChoice) {
		ctx.softToolManager.reset();
		ctx.turn.toolChoice = toolChoice.toolChoice;
	} else if (toolChoice?.soft) {
		ctx.softToolManager.setRequirement(toolChoice);
	}
	ctx.turn.toolChoice ??= ctx.softToolManager.getEscalationToolChoice();
	if (
		ctx.turn.toolChoice &&
		!["auto", "none", "required"].includes(ctx.turn.toolChoice) &&
		!toolNames.includes(ctx.turn.toolChoice)
	) {
		return {
			kind: "finish",
			status: "failed",
			source: "runtime",
			summary: `Required tool '${ctx.turn.toolChoice}' is unavailable.`,
		};
	}
	// If a new soft requirement activated, inject its reminder messages before
	// the model call. This avoids the cache-invalidating cost of forcing
	// tool_choice up front.
	const reminder = ctx.softToolManager.getReminder();
	if (reminder && reminder.length > 0) {
		for (const msg of reminder) {
			ctx.messages.push(msg);
			ctx.newMessages.push(msg);
			await emitMessagePair(ctx.emit, ctx.turn.turnId, msg);
		}
	}

	return CONTINUE;
}

/**
 * One provider request for the turn, including the request-scoped
 * transformContext rendering and the post-response token budget check.
 */
export async function requestProviderTurn(
	ctx: TurnContext,
): Promise<PhaseOutcome> {
	// Build the stable prefix: freeze system prompt + tool definitions.
	// This returns the cached snapshot on the fast path (same prompt + tools),
	// giving us byte-identical provider payloads for unchanged turns.
	// Build the stable prefix: freeze system prompt + tool definitions.
	// This caches the prefix on the stable-prefix tracker for KV-cache
	// optimization; the return value is intentionally discarded.
	const toolDefs = ctx.registry.toToolDefinitions();
	ctx.appendOnlyContext.build(ctx.context.systemPrompt ?? "", toolDefs);

	// Sync the full canonical conversation into the append-only log.
	// Only canonical messages go into the persistent log — transformContext
	// output is request-scoped and must NOT be persisted.
	ctx.appendOnlyContext.syncMessages(ctx.messages as AgentMessage[]);
	// transformContext is request-scoped only (ExtensionHooks, not
	// RunControlHooks) — its result must build this turn's outgoing payload
	// and nothing else. It must never be folded back onto the canonical
	// `messages`, or a transient injection (e.g. memory retrieval context)
	// silently becomes part of durable history. Persistent edits belong in
	// prepareNextTurn/beforeAgentStart instead.
	const transformResult = ctx.config.hooks?.transformContext
		? await runCancellableHook(
				"transform context",
				ctx.config.signal,
				hookSignal =>
					ctx.config.hooks?.transformContext?.(
						{
							messages: ctx.messages as AgentMessage[],
							iteration: ctx.iteration,
							signal: hookSignal,
						},
						hookSignal,
					),
			)
		: undefined;
	const abort = await checkRunAbort(ctx);
	if (abort.kind !== "continue") return abort;
	const requestMessages = transformResult?.messages as Message[] | undefined;

	const turnResult = await requestAssistantTurn({
		state: ctx.providerTurnState,
		messages: ctx.messages,
		presentationMessages: requestMessages,
		config: ctx.config,
		settings: ctx.settings,
		registry: ctx.registry,
		outputGuard: ctx.outputGuard,
		ttsrCoordinator: ctx.ttsrCoordinator,
		turnId: ctx.turn.turnId,
		toolChoice: ctx.turn.toolChoice,
		iteration: ctx.iteration,
		adaptiveObjective: ctx.adaptiveObjective,
		performedToolWork: ctx.performedToolWork,
		toolFailures: ctx.toolFailures,
		contextWasCompacted: ctx.contextWasCompacted,
		convertToLlm: ctx.config.convertToLlm ?? defaultConvertToLlm,
		emit: ctx.emit,
		intervene: input => intervene(ctx, input),
		isSteeringInterrupt,
		steeringInterruptSummary: STEERING_INTERRUPT_SUMMARY,
		onCompacted: compactedMessages => {
			// Proactive compaction during provider retry: clear and re-sync.
			ctx.appendOnlyContext.resetSyncCursor();
			ctx.appendOnlyContext.syncMessages(compactedMessages);
		},
	});
	if (turnResult.kind === "finish") {
		return {
			kind: "finish",
			status: turnResult.outcome.status,
			summary: turnResult.outcome.summary,
			source: turnResult.outcome.source,
		};
	}
	ctx.messages = turnResult.messages;
	ctx.contextWasCompacted = turnResult.contextWasCompacted;
	ctx.turn.response = turnResult.response;
	ctx.turn.prefixStability = turnResult.prefixStability;
	// Sync the canonical conversation to the append-only log after the turn.
	// This captures the assistant response and tool results for the next turn.
	ctx.appendOnlyContext.syncMessages(ctx.messages as AgentMessage[]);

	const tokenBudget = checkBudget(
		ctx.runBudget,
		"tokens",
		turnResult.response?.usage?.totalTokens ?? 0,
	);
	if (!tokenBudget.allowed) {
		await recordBudgetExhaustion(ctx, tokenBudget);
		return budgetExhaustedOutcome(tokenBudget);
	}
	return CONTINUE;
}

/**
 * Handle the provider response: record the assistant message, run text-level
 * loop detection (one nudge, then a block), or fail the run.
 */
export async function processAssistantResponse(
	ctx: TurnContext,
): Promise<PhaseOutcome> {
	const response = ctx.turn.response;
	const processResult = await processProviderResponse({
		response,
		registry: ctx.registry,
		outputGuard: ctx.outputGuard ?? null,
		messages: ctx.messages,
		newMessages: ctx.newMessages,
		turnId: ctx.turn.turnId,
		iteration: ctx.iteration,
		emit: ctx.emit,
		config: ctx.config,
	});

	const abort = await checkRunAbort(ctx);
	if (abort.kind !== "continue") return abort;

	if (!processResult.success) {
		return {
			kind: "finish",
			status: "failed",
			summary: processResult.errorMessage ?? "Model returned empty response.",
			source: "runtime",
		};
	}
	ctx.turn.toolCalls = processResult.toolCalls;
	ctx.turn.assistant = processResult.assistant;
	if (processResult.toolCalls.length > 0) {
		ctx.performedToolWork = true;
	}

	// Text-level loop detection on assistant content
	const assistantText = processResult.assistant.content ?? "";
	if (assistantText.length > 200) {
		const loopHit = ctx.textLoopDetector.check(assistantText);
		if (loopHit) {
			// Bounded recovery: the first text-only hit injects one
			// strategy-change nudge (same escalation pattern as the soft-tool
			// manager); a second hit blocks the run. A first hit while tool
			// calls are landing is counted only — the run is making work
			// progress, so the batch runs as usual and the next text hit blocks.
			ctx.stagnationNudges++;
			ctx.textLoopDetector.reset();
			const hasToolWork = processResult.toolCalls.length > 0;
			if (ctx.stagnationNudges > 1) {
				await intervene(ctx, {
					kind: "loop",
					cause: "text_stagnation",
					detector: "text_loop_detector",
					message: `Text stagnation detected: ${loopHit}`,
					iteration: ctx.iteration,
					action: "change_strategy",
				});
				return {
					kind: "finish",
					status: "blocked",
					summary:
						"Agent entered a text stagnation loop — repeating content without progress.",
					source: "runtime",
				};
			}
			if (hasToolWork) {
				await intervene(ctx, {
					kind: "loop",
					cause: "text_stagnation",
					detector: "text_loop_detector",
					message: `Text stagnation detected while tools were running: ${loopHit}`,
					iteration: ctx.iteration,
					action: "change_strategy",
				});
			} else {
				await intervene(ctx, {
					kind: "loop",
					cause: "text_stagnation",
					detector: "text_loop_detector",
					message: `Text stagnation detected: ${loopHit}; strategy-change nudge injected.`,
					iteration: ctx.iteration,
					action: "change_strategy",
				});
				ctx.pendingMessages = [
					{
						role: "user",
						content: formatStagnationNudge(loopHit),
						timestamp: Date.now(),
					},
				];
				return REENTER;
			}
		}
	}
	return CONTINUE;
}
