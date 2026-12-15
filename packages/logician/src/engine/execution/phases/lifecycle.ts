import { resolveAgentSettings } from "../../configuration/agent-settings.ts";
import { shouldRunAcceptanceFinalization } from "../../guards/acceptance-contract.ts";
import { resolveTokenEncoding } from "../../providers/messages.ts";
import { selectNextTurnConfig } from "../config.ts";
import { runCancellableHook } from "../hooks.ts";
import { withSystemPrompt } from "../messages.ts";
import { createToolRegistry } from "../tools/registry.ts";
import { installCompactedMessages } from "./context.ts";

import { checkRunAbort } from "./outcomes.ts";
import { drainFollowUps, drainSteering } from "./steering.ts";
import { appendMessages, checkStopRules, intervene } from "./support.ts";
import {
	BREAK,
	CONTINUE,
	type PhaseOutcome,
	REENTER,
	type TurnContext,
} from "./types.ts";

/** Start a turn: advance the counter, emit turn_start, flush pending messages. */
export async function beginTurn(ctx: TurnContext): Promise<PhaseOutcome> {
	ctx.iteration++;
	const turnId = `turn_${ctx.iteration}`;
	ctx.turn = { turnId };
	await ctx.emit({ type: "turn_start", turnId });

	await appendMessages(ctx, ctx.pendingMessages);
	ctx.pendingMessages = [];
	return CONTINUE;
}

/** Close the turn: emit turn_end and reset the output guard. */
export async function endTurn(ctx: TurnContext): Promise<PhaseOutcome> {
	await ctx.emit({
		type: "turn_end",
		turnId: ctx.turn.turnId,
		stopReason: ctx.turn.stopReason,
		message: ctx.turn.assistant,
		toolResults: ctx.turn.batch?.messages,
	});

	// Reset output guard after each completed turn
	ctx.outputGuard?.reset();
	return CONTINUE;
}

/** Refresh run wiring and prepare canonical context before polling steering. */
export async function prepareNextTurn(ctx: TurnContext): Promise<PhaseOutcome> {
	const refreshed = ctx.config.refreshNextTurnConfig
		? await runCancellableHook(
				"refresh next turn config",
				ctx.config.signal,
				signal => ctx.config.refreshNextTurnConfig?.(signal),
			)
		: undefined;
	if (ctx.config.signal?.aborted) return checkRunAbort(ctx);
	const refreshedConfig = refreshed
		? selectNextTurnConfig(refreshed)
		: undefined;
	if (refreshedConfig) {
		Object.assign(ctx.config, refreshedConfig);
		ctx.tokenEncoding = resolveTokenEncoding(ctx.config.backend.model);
		ctx.settings = resolveAgentSettings(ctx.config);
		if ("systemPrompt" in refreshedConfig) {
			ctx.context.systemPrompt = refreshedConfig.systemPrompt;
			ctx.messages = withSystemPrompt(ctx.context.systemPrompt, ctx.messages);
		}
		if (refreshedConfig.tools !== undefined) {
			ctx.context.tools = refreshedConfig.tools;
		}
		ctx.registry = createToolRegistry(
			ctx.context,
			ctx.config,
			ctx.cache,
			ctx.context.tools ?? ctx.config.tools ?? [],
			ctx.registry,
		);
		// Model/system prompt changed — invalidate the append-only context.
		ctx.appendOnlyContext.reset();
	}

	const hooks = ctx.config.hooks;
	if (!hooks?.prepareNextTurn) return checkRunAbort(ctx);
	const prepared = await runCancellableHook(
		"prepareNextTurn",
		ctx.config.signal,
		signal =>
			hooks.prepareNextTurn?.(
				{
					messages: ctx.messages,
					iteration: ctx.iteration,
					hadToolCalls: !!ctx.turn.toolCalls?.length,
				},
				signal,
			),
	);
	if (!prepared?.messages) return checkRunAbort(ctx);
	if (prepared.compacted)
		await installCompactedMessages(ctx, prepared.messages);
	else ctx.messages = prepared.messages;
	return checkRunAbort(ctx);
}

/**
 * Decide whether the inner loop continues: a tool-terminated run still drains
 * follow-ups; stop hooks and acceptance stop rules exit; otherwise queued
 * steering re-enters the loop.
 */
export async function decideTurnContinuation(
	ctx: TurnContext,
): Promise<PhaseOutcome> {
	const toolCalls = ctx.turn.toolCalls ?? [];
	// Steering captured at tool admission belongs to the next request even when
	// every completed tool asked to terminate. Do not dequeue another message.
	if (ctx.turn.batch?.steeringMessages?.length) {
		await intervene(ctx, {
			kind: "continuation",
			cause: "steering",
			detector: "steering_queue",
			message: `Harness injected ${ctx.turn.batch.steeringMessages.length} steering message(s) before the next request.`,
			iteration: ctx.iteration,
		});
		return CONTINUE;
	}

	// when a tool signals terminate, still drain followUps before exiting.
	// This prevents skipping queued follow-up messages (e.g. steering
	// injected mid-turn) just because a tool requested termination.
	if (ctx.turn.batch?.terminated) {
		const followUpsOnTerminate = await drainFollowUps(ctx);
		const abort = await checkRunAbort(ctx);
		if (abort.kind !== "continue") return abort;
		if (followUpsOnTerminate.length > 0) {
			if (
				!followUpsOnTerminate.some(message =>
					String(message.content).startsWith("[continuation-nudge:"),
				)
			) {
				await intervene(ctx, {
					kind: "continuation",
					cause: "follow_up_after_termination",
					detector: "follow_up_queue",
					message: `Harness scheduled ${followUpsOnTerminate.length} follow-up message(s) after tool termination.`,
					iteration: ctx.iteration,
				});
			}
			ctx.pendingMessages = followUpsOnTerminate;

			// Re-enter inner loop with follow-up messages
			return REENTER;
		}
		return { kind: "finish", status: "completed", source: "runtime" };
	}

	// Stop hooks only run after text-only replies.
	const stop =
		toolCalls.length === 0 && ctx.config.hooks?.shouldStopAfterTurn
			? ((await runCancellableHook(
					"shouldStopAfterTurn",
					ctx.config.signal,
					hookSignal =>
						ctx.config.hooks?.shouldStopAfterTurn?.(
							{
								messages: ctx.messages,
								iteration: ctx.iteration,
								hadToolCalls: false,
							},
							hookSignal,
						),
				)) ?? false)
			: false;
	const abort = await checkRunAbort(ctx);
	if (abort.kind !== "continue") return abort;
	if (stop) return { kind: "finish", status: "completed", source: "runtime" };
	if (shouldRunAcceptanceFinalization(ctx.resolved) && checkStopRules(ctx)) {
		ctx.runController.requestAcceptanceStop();
		return BREAK;
	}
	if (toolCalls.length === 0 && !ctx.softToolManager.stateValue.requirement) {
		return BREAK;
	}

	const steering = await drainSteering(ctx);
	if (steering.length > 0) {
		await intervene(ctx, {
			kind: "continuation",
			cause: "steering",
			detector: "steering_queue",
			message: `Harness injected ${steering.length} steering message(s) into the next turn.`,
			iteration: ctx.iteration,
		});
	}
	ctx.pendingMessages = steering;
	return CONTINUE;
}
