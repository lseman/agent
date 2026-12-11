import type { Tool } from "../../contracts/messages.ts";
import { executePreparedTool } from "./execution.ts";
import { prepareToolCalls, rejectTruncatedToolCalls } from "./preparation.ts";
import { runToolSchedule } from "./scheduler.ts";
import type { ToolBatchControllerOptions, ToolBatchResult } from "./types.ts";

export type { ToolBatchControllerOptions, ToolBatchResult } from "./types.ts";

/** Deterministic preflight, bounded execution, and ordered conversation results. */
export async function executeToolBatch(
	options: ToolBatchControllerOptions,
): Promise<ToolBatchResult> {
	if (options.rawStopReason === "length")
		return rejectTruncatedToolCalls(options);
	const plans = await prepareToolCalls(options);
	const failure = new AbortController();
	const signal = options.signal
		? AbortSignal.any([options.signal, failure.signal])
		: failure.signal;
	const executionOptions = { ...options, signal };
	const outcomes = await runToolSchedule(plans, {
		concurrency:
			options.toolExecution === "parallel" ? options.maxParallelTools : 1,
		isSequential: plan =>
			isSequentialCall(
				options.registry.get(plan.prepared.call.name)?.executionMode,
				plan.args,
			),
		execute: plan =>
			executePreparedTool(plan, executionOptions, error =>
				failure.abort(error),
			),
		onFailure: error => failure.abort(error),
	});

	return {
		messages: outcomes.map(outcome => outcome.message),
		terminated:
			outcomes.length > 0 && outcomes.every(outcome => outcome.terminate),
		executedToolCallIds: outcomes
			.filter(outcome => outcome.executed)
			.flatMap(outcome => [
				outcome.toolCallId,
				...(outcome.nested?.executedToolCallIds ?? []),
			]),
		failedToolCalls: outcomes.reduce(
			(n, outcome) =>
				n +
				Number(outcome.message.isError === true) +
				(outcome.nested?.failedToolCalls ?? 0),
			0,
		),
		permissionDenials:
			plans.filter(plan => plan.permissionDenied).length +
			outcomes.reduce(
				(n, outcome) => n + (outcome.nested?.permissionDenials ?? 0),
				0,
			),
		budgetDenied: outcomes.find(outcome => outcome.nested?.budgetDenied)?.nested
			?.budgetDenied,
	};
}

function isSequentialCall(
	mode: Tool["executionMode"],
	args: Record<string, unknown>,
): boolean {
	if (mode === undefined) return false;
	try {
		return (typeof mode === "function" ? mode(args) : mode) !== "parallel";
	} catch {
		return true;
	}
}
