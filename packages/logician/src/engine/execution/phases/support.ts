import type { ResolvedAcceptance } from "../../guards/acceptance-contract.ts";

import { resolveEffectiveAcceptance } from "../../guards/acceptance-contract.ts";

import type { InterventionInput } from "../../policy/intervention-controller.ts";

import { lastAssistantContent } from "../messages.ts";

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

/** Lazy-resolve the run's acceptance contract. */
export function resolveAcceptance(ctx: TurnContext): ResolvedAcceptance {
	if (!ctx.resolvedAcceptance) {
		const raw = ctx.config.getAcceptanceConfig?.() ?? ctx.config.acceptance;
		ctx.resolvedAcceptance = resolveEffectiveAcceptance({ explicit: raw });
	}
	return ctx.resolvedAcceptance;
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
