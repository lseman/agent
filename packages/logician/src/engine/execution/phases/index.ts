import { channel } from "node:diagnostics_channel";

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
import { checkProviderBudget } from "./outcomes.ts";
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

const phaseChannel = channel("logician.agent.phase");

// ── Phase sequences ──────────────────────────────────────────────────────────

/** Per-turn sequence: one provider round-trip and everything around it. */
const TURN_PHASES: readonly LoopPhase[] = [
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

/** Leave the loop's finalization and transcript ownership with the caller. */
export async function runPhaseSequence(
	ctx: TurnContext,
): Promise<PhaseOutcome> {
	for (const phase of TURN_PHASES) {
		const start = phaseChannel.hasSubscribers ? performance.now() : undefined;
		let outcome: PhaseOutcome | undefined;
		try {
			outcome = await phase(ctx);
		} finally {
			if (start !== undefined) {
				// The budget gate precedes beginTurn, which assigns the new turn ID.
				const pending = phase === checkProviderBudget;
				phaseChannel.publish({
					turnId: pending ? `turn_${ctx.iteration + 1}` : ctx.turn.turnId,
					iteration: pending ? ctx.iteration + 1 : ctx.iteration,
					phase: phase.name,
					durationMs: performance.now() - start,
					outcome: outcome?.kind ?? "threw",
				});
			}
		}
		if (outcome.kind !== "continue") return outcome;
	}
	return CONTINUE;
}

export {
	checkRunAbort,
	finalizeRun,
	finishRun,
	settleRun,
} from "./outcomes.ts";
export {
	createSteeringInterruptReason,
	drainSteering,
	STEERING_INTERRUPT_SUMMARY,
} from "./steering.ts";
export type { TurnContext } from "./types.ts";
