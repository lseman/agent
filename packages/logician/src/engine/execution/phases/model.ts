import type { AgentMessage, Message } from "../../contracts/messages.ts";
import { runCancellableHook } from "../hooks.ts";

import { processProviderResponse } from "../provider/response.ts";

import { requestAssistantTurn } from "../provider/turn.ts";
import { checkRunAbort } from "./outcomes.ts";
import { appendMessages, intervene } from "./support.ts";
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
	if (reminder) await appendMessages(ctx, reminder);
	return CONTINUE;
}

export async function requestProviderTurn(
	ctx: TurnContext,
): Promise<PhaseOutcome> {
	const tools = ctx.registry.toToolDefinitions(ctx.turn.toolChoice);
	ctx.appendOnlyContext.build(ctx.context.systemPrompt ?? "", tools);
	// Only the canonical transcript belongs in the persistent log.
	ctx.appendOnlyContext.syncMessages(ctx.messages as AgentMessage[]);
	return requestAssistantTurn(ctx, tools);
}

/**
 * Handle the provider response: record the assistant message, run text-level
 * loop detection (one nudge, then a block), or fail the run.
 */
export async function processAssistantResponse(
	ctx: TurnContext,
): Promise<PhaseOutcome> {
	const processResult = await processProviderResponse(ctx);

	const abort = await checkRunAbort(ctx);
	if (abort.kind !== "continue") return abort;

	if (!processResult.success) {
		return {
			kind: "finish",
			status: "failed",
			summary: processResult.errorMessage,
			source: "runtime",
		};
	}
	ctx.turn.stopReason = processResult.stopReason;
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
			await intervene(ctx, {
				kind: "loop",
				cause: "text_stagnation",
				detector: "text_loop_detector",
				message: hasToolWork
					? `Text stagnation detected while tools were running: ${loopHit}`
					: `Text stagnation detected: ${loopHit}; strategy-change nudge injected.`,
				iteration: ctx.iteration,
				action: "change_strategy",
			});
			if (hasToolWork) return CONTINUE;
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
	return CONTINUE;
}
