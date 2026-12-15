import {
	MAX_ESCALATIONS,
	SoftToolRequirementExceededError,
} from "../../guards/soft-tool-requirement.ts";

import { checkBudget } from "../../policy/exit-path.ts";

import { executeToolBatch } from "../tools/batch.ts";
import { budgetExhaustedOutcome, recordBudgetExhaustion } from "./outcomes.ts";
import { drainSteering } from "./steering.ts";
import { appendMessages, intervene } from "./support.ts";
import { CONTINUE, type PhaseOutcome, type TurnContext } from "./types.ts";

/** Execute the turn's tool batch and fold the results into the conversation. */
export async function executeToolCalls(
	ctx: TurnContext,
): Promise<PhaseOutcome> {
	const toolCalls = ctx.turn.toolCalls ?? [];
	const rawStopReason =
		(ctx.turn.response?.stopReason as "stop" | "length" | "error") ?? "stop";
	const toolBudget = checkBudget(ctx.runBudget, "tool_batch", toolCalls.length);
	if (!toolBudget.allowed) {
		await recordBudgetExhaustion(ctx, toolBudget);
		return budgetExhaustedOutcome(toolBudget);
	}

	const batch = await executeToolBatch({
		registry: ctx.registry,
		runBudget: ctx.runBudget,
		onToolEvidence: evidence => {
			ctx.toolEvidence ??= [];
			ctx.toolEvidence.push(evidence);
		},
		toolCalls,
		getSteeringMessages: ctx.config.hooks?.getSteeringMessages
			? () => drainSteering(ctx)
			: undefined,
		rawStopReason,
		toolExecution: ctx.settings.toolExecution,
		maxParallelTools: ctx.config.maxParallelTools,
		iteration: ctx.iteration,
		signal: ctx.config.signal,
		hooks: ctx.config.hooks,
		permissions: ctx.config.permissions,
		onPermissionRequest: ctx.config.onPermissionRequest,
		emit: ctx.emit,
	});
	ctx.turn.batch = batch;
	ctx.toolFailures += batch.failedToolCalls ?? 0;
	await appendMessages(ctx, batch.messages);
	// Preserve queued input after paired results even when a budget stops the run.
	if (batch.steeringMessages) await appendMessages(ctx, batch.steeringMessages);
	if (batch.budgetDenied) {
		await recordBudgetExhaustion(ctx, batch.budgetDenied);
		return budgetExhaustedOutcome(batch.budgetDenied);
	}
	return CONTINUE;
}

/**
 * Soft tool requirement compliance: a requirement unmet after the bounded
 * escalation budget aborts the run.
 */
export async function enforceSoftToolCompliance(
	ctx: TurnContext,
): Promise<PhaseOutcome> {
	const toolCalls = ctx.turn.toolCalls ?? [];
	const requirement = ctx.softToolManager.stateValue.requirement;
	if (!requirement) return CONTINUE;
	const toolCallObjects = toolCalls.map(tc => {
		let args: Record<string, unknown> = {};
		try {
			args = JSON.parse(tc.arguments ?? "{}");
		} catch {
			args = {};
		}
		return { name: tc.name, arguments: args };
	});
	try {
		const satisfied = ctx.softToolManager.checkCompliance(toolCallObjects);
		if (satisfied) ctx.softToolManager.reset();
	} catch (err) {
		if (err instanceof SoftToolRequirementExceededError) {
			const { toolName } = requirement;
			await intervene(ctx, {
				kind: "loop",
				cause: "soft_tool_requirement_exceeded",
				detector: "soft_tool_requirement",
				message: `Soft tool requirement for '${toolName}' was not satisfied after ${MAX_ESCALATIONS} forced turns; aborting.`,
				iteration: ctx.iteration,
				action: "stop",
			});
			return {
				kind: "finish",
				status: "blocked",
				summary:
					"Soft tool requirement was not met after repeated escalations.",
				source: "runtime",
			};
		}
		throw err;
	}
	return CONTINUE;
}

/** Repeated permission denials pause autonomous execution for the user. */
export async function checkPermissionEscalation(
	ctx: TurnContext,
): Promise<PhaseOutcome> {
	const batch = ctx.turn.batch;
	if (!batch) return CONTINUE;
	const permissionEscalation = ctx.runController.recordPermissionBatch({
		denials: batch.permissionDenials,
		executed: batch.executedToolCallIds.length,
	});
	if (permissionEscalation) {
		await intervene(ctx, {
			kind: "loop",
			cause: "permission_denials",
			detector: "permission_escalation",
			message:
				"Autonomous execution paused after repeated permission denials. User authorization or a different task scope is required.",
			iteration: ctx.iteration,
			action: "pause",
			counters: {
				consecutive: permissionEscalation.consecutive,
				total: permissionEscalation.total,
			},
			limits: { consecutive: 3, total: 20 },
		});
		return {
			kind: "finish",
			status: "needs_input",
			summary:
				"Repeated permission denials require user authorization or a safer scope.",
			source: "runtime",
		};
	}
	return CONTINUE;
}
