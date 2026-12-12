import type { Message } from "../../contracts/messages.ts";
import type { RunBudgetDecision } from "../../contracts/run-budget.ts";
import {
	formatVerificationRepair,
	shouldRunAcceptanceFinalization,
	verifyAcceptanceCommands,
} from "../../guards/acceptance-contract.ts";
import { evaluateStopPolicies } from "../../policy/execution-policy.ts";
import { checkBudget } from "../../policy/exit-path.ts";
import { createVerifiedStopPolicy } from "../../policy/verified-stop-policy.ts";

import { lastAssistantContent } from "../messages.ts";
import {
	drainFollowUps,
	isSteeringInterrupt,
	STEERING_INTERRUPT_SUMMARY,
} from "./steering.ts";
import { intervene } from "./support.ts";
import {
	BREAK,
	CONTINUE,
	type PhaseOutcome,
	type RunFinishOutcome,
	type TurnContext,
} from "./types.ts";

/** Emit the agent_end event and return the finalized transcript. */
export async function finishRun(
	ctx: TurnContext,
	outcome: RunFinishOutcome,
): Promise<Message[]> {
	await ctx.config.onContextUpdated?.(ctx.messages);
	await ctx.emit({
		type: "agent_end",
		messages: ctx.newMessages,
		status: outcome.status,
		summary: outcome.summary,
		stepCount: ctx.iteration,
	});
	return ctx.newMessages;
}

/** Intervention shared by every budget-exhaustion finish. */
export async function recordBudgetExhaustion(
	ctx: TurnContext,
	decision: RunBudgetDecision,
): Promise<void> {
	await intervene(ctx, {
		kind: "budget",
		cause: "run_budget",
		detector: "run_budget",
		message: decision.reason ?? "Run budget exhausted.",
		iteration: ctx.iteration,
		counters: {
			providerCalls: decision.snapshot.providerCalls,
			toolCalls: decision.snapshot.toolCalls,
			elapsedMs: decision.snapshot.elapsedMs,
		},
	});
}

export function budgetExhaustedOutcome(
	decision: RunBudgetDecision,
): Extract<PhaseOutcome, { kind: "finish" }> {
	return {
		kind: "finish",
		status: "blocked",
		summary: decision.reason,
		source: "runtime",
	};
}

// ── Outer-loop phases ────────────────────────────────────────────────────────

/** Abort gate: a cancelled signal ends the run before any provider work. */
export async function checkRunAbort(ctx: TurnContext): Promise<PhaseOutcome> {
	if (ctx.config.signal?.aborted) {
		const steeringInterrupt = isSteeringInterrupt(ctx.config.signal);
		if (!steeringInterrupt) {
			await ctx.emit({ type: "error", message: "Operation aborted" });
		}
		return {
			kind: "finish",
			status: "cancelled",
			summary: steeringInterrupt
				? STEERING_INTERRUPT_SUMMARY
				: "Operation aborted before the provider request.",
			source: "runtime",
		};
	}
	return CONTINUE;
}

/**
 * After the tool loop drains: queued follow-ups re-enter the outer loop;
 * otherwise the run proceeds to the stop-policy and acceptance phases.
 */
async function drainPostTurnFollowUps(
	ctx: TurnContext,
): Promise<"continue" | "proceed"> {
	const followUps = ctx.runController.acceptanceStopRequested
		? []
		: await drainFollowUps(ctx);
	if (followUps.length > 0) {
		await intervene(ctx, {
			kind: "continuation",
			cause: "follow_up",
			detector: "follow_up_queue",
			message: `Harness scheduled ${followUps.length} follow-up message(s) for the next turn.`,
			iteration: ctx.iteration,
		});
	}
	ctx.pendingMessages = followUps;
	return ctx.pendingMessages.length > 0 ? "continue" : "proceed";
}

/** Structured stop policies may finish or steer the run. */
async function evaluateStopPolicyPhase(
	ctx: TurnContext,
): Promise<PhaseOutcome> {
	const stopPolicies = [
		...(ctx.config.verifiedStopEnabled === true
			? [createVerifiedStopPolicy()]
			: []),
		...(ctx.config.stopPolicies ?? []),
	];
	const decision = await evaluateStopPolicies(
		stopPolicies,
		{
			messages: ctx.messages,
			newMessages: ctx.newMessages,
			toolEvidence: ctx.toolEvidence,
			iteration: ctx.iteration,
			signal: ctx.config.signal,
		},
		evaluation => ctx.emit({ type: "policy_evaluation", ...evaluation }),
	);
	if (decision?.action === "finish") {
		return {
			kind: "finish",
			status: decision.status,
			summary: decision.summary,
			source: "structured",
		};
	}
	if (decision?.action === "continue" && decision.messages.length > 0) {
		await intervene(ctx, {
			kind: "continuation",
			cause: "stop_policy",
			detector: "structured_stop_policy",
			message: `Stop policy ${decision.policyId} requested continuation with ${decision.messages.length} message(s).`,
			iteration: ctx.iteration,
		});
		ctx.pendingMessages = decision.messages;
		return CONTINUE;
	}
	return BREAK;
}

/**
 * Deterministic verification gets one bounded repair turn. This happens only
 * after the ordinary autonomous policy considers the work finished.
 */
async function runAcceptanceRepairPhase(
	ctx: TurnContext,
): Promise<PhaseOutcome> {
	if (ctx.resolved.verify.length > 0) {
		await ctx.emit({
			type: "acceptance_start",
			level: ctx.resolved.level,
			criteriaCount: ctx.resolved.criteria.length,
		});
		ctx.cachedVerificationResults = await verifyAcceptanceCommands(
			ctx.resolved,
			{ cwd: ctx.config.cwd, signal: ctx.config.signal },
		);
		for (const result of ctx.cachedVerificationResults) {
			await ctx.emit({
				type: "acceptance_verify",
				command: result.command,
				result: result.result,
				summary: result.summary,
			});
		}
		if (
			ctx.runController.requestVerificationRepair(
				ctx.cachedVerificationResults,
				ctx.iteration < ctx.maxIterations,
			)
		) {
			const content = formatVerificationRepair(ctx.cachedVerificationResults);
			await intervene(ctx, {
				kind: "verification",
				cause: "verification_failed",
				detector: "acceptance_verifier",
				message: content,
				iteration: ctx.iteration,
				action: "recover",
				limits: { repairAttempts: 1 },
			});
			await intervene(ctx, {
				kind: "continuation",
				cause: "verification_repair",
				detector: "acceptance_verifier",
				message: `Acceptance verification failed — injecting repair prompt for ${ctx.cachedVerificationResults?.length ?? 0} command(s).`,
				iteration: ctx.iteration,
			});
			ctx.pendingMessages = [{ role: "user", content, timestamp: Date.now() }];
			return CONTINUE;
		}
	}
	return BREAK;
}

/** The only idle-run decision point: queued work, explicit policies, then verification. */
export async function settleRun(ctx: TurnContext): Promise<PhaseOutcome> {
	const followUps = await drainPostTurnFollowUps(ctx);
	const abort = await checkRunAbort(ctx);
	if (abort.kind !== "continue") return abort;
	if (followUps === "continue") return CONTINUE;
	const policy = await evaluateStopPolicyPhase(ctx);
	if (policy.kind !== "break") return policy;
	return runAcceptanceRepairPhase(ctx);
}

/** Terminal sequence after the loop exits: finalization plus agent_end. */
export async function finalizeRun(ctx: TurnContext): Promise<Message[]> {
	if (ctx.iteration >= ctx.maxIterations) {
		await ctx.emit({
			type: "max_iterations",
			iterations: ctx.iteration,
			limit: ctx.maxIterations,
		});
	}

	// ── Acceptance finalization ────────────────────────────────────────
	if (shouldRunAcceptanceFinalization(ctx.resolved)) {
		let verificationResults = ctx.cachedVerificationResults;
		if (!verificationResults) {
			verificationResults = await verifyAcceptanceCommands(ctx.resolved, {
				cwd: ctx.config.cwd,
				signal: ctx.config.signal,
			});
			for (const result of verificationResults) {
				await ctx.emit({
					type: "acceptance_verify",
					command: result.command,
					result: result.result,
					summary: result.summary,
				});
			}
		}

		const hasFailures = verificationResults.some(
			r =>
				r.result === "failed" &&
				!ctx.resolved.verify.find(v => v.command === r.command)?.allowFailure,
		);

		ctx.acceptanceFailed = hasFailures;

		await ctx.emit({
			type: "acceptance_complete",
			status: hasFailures ? "failed" : "passed",
		});
	}

	// Final output guard reset when agent ends
	ctx.outputGuard?.reset();
	// Acceptance failure must take precedence over a model-declared `done`.
	if (ctx.acceptanceFailed) {
		return finishRun(ctx, {
			status: "failed",
			summary:
				"Acceptance contract not satisfied after the configured finalization turns.",
			source: "runtime",
		});
	}
	if (ctx.config.signal?.aborted) {
		return finishRun(ctx, {
			status: "cancelled",
			summary: isSteeringInterrupt(ctx.config.signal)
				? STEERING_INTERRUPT_SUMMARY
				: "Operation aborted.",
			source: "runtime",
		});
	}

	const finalText = lastAssistantContent(ctx.newMessages);
	return finishRun(ctx, {
		status: ctx.iteration >= ctx.maxIterations ? "failed" : "completed",
		summary: finalText || undefined,
		source:
			ctx.iteration >= ctx.maxIterations ||
			!ctx.executionPolicy.embeddedPoliciesEnabled
				? "runtime"
				: "heuristic",
	});
}

// ── Inner-loop (per-turn) phases ─────────────────────────────────────────────

/** Budget gate for the upcoming provider call. */
export async function checkProviderBudget(
	ctx: TurnContext,
): Promise<PhaseOutcome> {
	const decision = checkBudget(ctx.runBudget, "provider_call");
	if (!decision.allowed) {
		await recordBudgetExhaustion(ctx, decision);
		return budgetExhaustedOutcome(decision);
	}
	return CONTINUE;
}
