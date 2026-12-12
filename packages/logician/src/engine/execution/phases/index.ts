import type { Message } from "../../contracts/messages.ts";
import { manageContextBudget } from "./context.ts";
import {
	beginTurn,
	decideTurnContinuation,
	endTurn,
	prepareNextTurn,
} from "./lifecycle.ts";
import {
	applySoftToolRequirements,
	processAssistantResponse,
	requestProviderTurn,
} from "./model.ts";
import { checkProviderBudget, finishRun } from "./outcomes.ts";
import {
	checkPermissionEscalation,
	enforceSoftToolCompliance,
	executeToolCalls,
} from "./tools.ts";
import {
	CONTINUE,
	type LoopPhase,
	type PhaseOutcome,
	type TurnContext,
} from "./types.ts";

// ── Phase sequences ──────────────────────────────────────────────────────────

/** Per-turn sequence: one provider round-trip and everything around it. */
export const TURN_PHASES: readonly LoopPhase[] = [
	checkProviderBudget,
	beginTurn,
	applySoftToolRequirements,
	requestProviderTurn,
	processAssistantResponse,
	executeToolCalls,
	enforceSoftToolCompliance,
	checkPermissionEscalation,
	manageContextBudget,
	endTurn,
	prepareNextTurn,
	decideTurnContinuation,
];

/**
 * Run a phase sequence until one phase breaks or finishes. `finish` results
 * are materialized into the run's final transcript; completing the sequence
 * returns `continue`.
 */
export async function runPhaseSequence(
	ctx: TurnContext,
	phases: readonly LoopPhase[],
): Promise<PhaseOutcome | Message[]> {
	for (const phase of phases) {
		const outcome = await phase(ctx);
		if (outcome.kind === "finish") {
			return finishRun(ctx, outcome);
		}
		if (outcome.kind === "break" || outcome.kind === "reenter") {
			return outcome;
		}
	}
	return CONTINUE;
}

export { manageContextBudget } from "./context.ts";
export {
	beginTurn,
	decideTurnContinuation,
	endTurn,
	prepareNextTurn,
} from "./lifecycle.ts";
export {
	applySoftToolRequirements,
	processAssistantResponse,
	requestProviderTurn,
} from "./model.ts";

export {
	checkProviderBudget,
	checkRunAbort,
	finalizeRun,
	finishRun,
	settleRun,
} from "./outcomes.ts";
export {
	createSteeringInterruptReason,
	drainFollowUps,
	drainSteering,
	STEERING_INTERRUPT_SUMMARY,
} from "./steering.ts";
export { checkStopRules, intervene, resolveAcceptance } from "./support.ts";

export {
	checkPermissionEscalation,
	enforceSoftToolCompliance,
	executeToolCalls,
} from "./tools.ts";
export type {
	LoopPhase,
	PhaseOutcome,
	RunFinishOutcome,
	TurnContext,
	TurnState,
} from "./types.ts";
