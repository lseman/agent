import type { Message } from "../../contracts/messages.ts";
import { runCancellableHook } from "../hooks.ts";

import { assistantText } from "../messages.ts";

import type { TurnContext } from "./types.ts";

// A steering interrupt cancels the in-flight provider call to redirect the
// run, not to stop it — the harness auto-continues with the queued steering
// text right after. Matched by exact summary text so both the loop runner
// (which produces it) and the harness (which decides whether to resume as a
// plain turn vs. an autonomous continuation) agree on what counts as one.
export const STEERING_INTERRUPT_SUMMARY =
	"Current provider response interrupted to apply steering.";

export const STEERING_INTERRUPT_NAME = "SteeringInterruptError";

export function createSteeringInterruptReason(): Error {
	const error = new Error(STEERING_INTERRUPT_SUMMARY);
	error.name = STEERING_INTERRUPT_NAME;
	return error;
}

export function isSteeringInterrupt(signal: AbortSignal | undefined): boolean {
	return (
		signal?.aborted === true &&
		signal.reason instanceof Error &&
		signal.reason.name === STEERING_INTERRUPT_NAME
	);
}

/** Drain queued steering messages (host hook). */
export async function drainSteering(ctx: TurnContext): Promise<Message[]> {
	if (!ctx.config.hooks?.getSteeringMessages) return [];
	return (
		(await runCancellableHook(
			"getSteeringMessages",
			ctx.config.signal,
			hookSignal =>
				ctx.config.hooks?.getSteeringMessages?.(
					{
						messages: ctx.messages,
						iteration: ctx.iteration,
					},
					hookSignal,
				),
		)) ?? []
	);
}

/** Drain queued follow-up messages (host hook). */
export async function drainFollowUps(ctx: TurnContext): Promise<Message[]> {
	if (!ctx.config.hooks?.getFollowUpMessages) return [];
	return (
		(await runCancellableHook(
			"getFollowUpMessages",
			ctx.config.signal,
			hookSignal =>
				ctx.config.hooks?.getFollowUpMessages?.(
					{
						messages: ctx.messages,
						iteration: ctx.iteration,
						assistantText: assistantText(ctx.newMessages.at(-1)),
						stopReason: ctx.turn.stopReason ?? "stop",
					},
					hookSignal,
				),
		)) ?? []
	);
}
