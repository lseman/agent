import { shouldRunAcceptanceFinalization } from "../../guards/acceptance-contract.ts";
import { runCancellableHook } from "../hooks.ts";

import { emitMessagePair } from "../messages.ts";

import { checkRunAbort } from "./outcomes.ts";
import { prepareTurnContext } from "./preparation.ts";
import { drainFollowUps, drainSteering } from "./steering.ts";
import { checkStopRules, intervene } from "./support.ts";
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

	if (ctx.pendingMessages.length > 0) {
		for (const pending of ctx.pendingMessages) {
			ctx.messages.push(pending);
			ctx.newMessages.push(pending);
			await emitMessagePair(ctx.emit, turnId, pending);
		}
		ctx.pendingMessages = [];
	}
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
	await prepareTurnContext(ctx);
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
			ctx.hasMoreToolCalls = false;
			// Re-enter inner loop with follow-up messages
			return REENTER;
		}
		return { kind: "finish", status: "completed", source: "runtime" };
	}

	// only invoke shouldStopAfterTurn when no tool calls ran.
	// Tool turns always continue unless the hook is explicitly wired to stop
	// on tool turns — checking it unconditionally causes premature exits when
	// hooks have stale state from a previous no-tool turn.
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
	// Acceptance stop rules take priority
	let acceptanceStop = false;
	if (!stop && shouldRunAcceptanceFinalization(ctx.resolved)) {
		acceptanceStop = checkStopRules(ctx);
	}
	if (stop || acceptanceStop) {
		if (stop) return { kind: "finish", status: "completed", source: "runtime" };
		ctx.runController.requestAcceptanceStop();
		return BREAK;
	}
	// If no tools ran and the model hasn't asked us to stop, there's
	// nothing left to do — exit the loop. This matches oh-my-pi's
	// natural termination: the inner loop exits when hasMoreToolCalls
	// is false and pendingMessages is empty, then the outer loop
	// falls through to stop policies. We must return BREAK so the
	// inner loop exits cleanly instead of looping forever.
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
