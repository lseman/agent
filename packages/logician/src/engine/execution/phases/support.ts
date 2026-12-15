import type { Message } from "../../contracts/messages.ts";

import type { InterventionInput } from "../../policy/intervention-controller.ts";

import { emitMessagePair, lastAssistantContent } from "../messages.ts";

import type { TurnContext } from "./types.ts";

// ── Shared helpers ───────────────────────────────────────────────────────────

/** Emit a harness intervention for the shared context. */
export function intervene(
	ctx: TurnContext,
	input: InterventionInput,
): Promise<void> | void {
	return ctx.emit({
		type: "harness_intervention",
		...ctx.interventionController.record(input),
	});
}

/** True when the last assistant content matches a configured stop rule. */
export function checkStopRules(ctx: TurnContext): boolean {
	const resolved = ctx.resolved;
	if (!resolved.stopRules?.length) return false;
	const text = lastAssistantContent(ctx.newMessages);
	for (const rule of resolved.stopRules) {
		if (text.includes(rule)) return true;
	}
	return false;
}

/** Commit in event order so listeners only see messages already delivered. */
export async function appendMessages(
	ctx: TurnContext,
	messages: readonly Message[],
) {
	for (const message of messages) {
		ctx.messages.push(message);
		ctx.newMessages.push(message);
		await emitMessagePair(ctx.emit, ctx.turn.turnId, message);
	}
}
