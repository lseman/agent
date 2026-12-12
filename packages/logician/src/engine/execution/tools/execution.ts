import { randomUUID } from "node:crypto";
import { createToolResultMessage } from "../../providers/messages.ts";
import { EventDelivery } from "../events/delivery.ts";
import { runCancellableHook } from "../hooks.ts";
import {
	CANCELLED_TOOL_RESULT,
	type PreparedToolPlan,
	type ToolBatchControllerOptions,
	type ToolBatchResult,
	type ToolCallOutcome,
} from "./types.ts";
export async function executePreparedTool(
	plan: PreparedToolPlan,
	options: ToolBatchControllerOptions,
	onDeliveryFailure: (error: unknown) => void,
	executeBatch: (
		options: ToolBatchControllerOptions,
	) => Promise<ToolBatchResult>,
): Promise<ToolCallOutcome> {
	const { registry, signal, iteration, emit } = options;
	const { prepared, args } = plan;
	let resultText =
		plan.immediateContent ??
		(signal?.aborted ? CANCELLED_TOOL_RESULT : undefined);
	let isError = plan.immediateError || resultText === CANCELLED_TOOL_RESULT;
	let explicitIsError: boolean | undefined = isError ? true : undefined;
	let resultDetails: Record<string, unknown> | undefined;
	let terminate = false;
	let accepting = true;
	let executed = false;
	const nestedScope = new AbortController();
	let nestedTail: Promise<unknown> = Promise.resolve();
	let nestedPending = 0;
	let nestedCount = 0;
	const nested: ToolBatchResult = {
		messages: [],
		terminated: false,
		executedToolCallIds: [],
		permissionDenials: 0,
		failedToolCalls: 0,
	};
	if (resultText === undefined) {
		const updates = new EventDelivery(emit, onDeliveryFailure);
		let result: Awaited<ReturnType<typeof registry.execute>>;
		try {
			result = await registry.execute(
				prepared.call,
				{
					signal,
					callTool: async (name, input, callerSignal) => {
						if (nestedScope.signal.aborted)
							throw new Error("Tool composition scope is closed");
						if (["eval", "workpool", "completion", "wait"].includes(name))
							throw new Error("Recursive kernel tool calls are not supported");
						if (nestedPending >= 32 || ++nestedCount > 100)
							throw new Error("Tool composition call budget exceeded");
						const nestedSignal = AbortSignal.any([
							nestedScope.signal,
							...(signal ? [signal] : []),
							...(callerSignal ? [callerSignal] : []),
						]);
						nestedPending++;
						const run = nestedTail.then(async () => {
							nestedSignal.throwIfAborted();
							const budget = options.runBudget?.requestToolBatch(1);
							if (budget && !budget.allowed) {
								nested.budgetDenied = budget;
								throw new Error(budget.reason ?? "Tool-call budget exhausted");
							}
							const batch = await executeBatch({
								...options,
								getSteeringMessages: undefined,
								signal: nestedSignal,
								toolCalls: [
									{ id: randomUUID(), name, arguments: JSON.stringify(input) },
								],
								rawStopReason: "stop",
								toolExecution: "sequential",
							});
							nested.executedToolCallIds.push(...batch.executedToolCallIds);
							nested.permissionDenials += batch.permissionDenials;
							nested.failedToolCalls =
								(nested.failedToolCalls ?? 0) + (batch.failedToolCalls ?? 0);
							nested.budgetDenied ??= batch.budgetDenied;
							const message = batch.messages[0];
							if (message?.role !== "tool")
								throw new Error("Missing nested tool result");
							if (batch.terminated) {
								terminate = true;
								nestedScope.abort(
									new Error("Nested tool terminated composition"),
								);
							}
							return {
								content: String(message.content),
								isError: message.isError === true,
							};
						});
						nestedTail = run.catch(() => {});
						try {
							return await run;
						} finally {
							nestedPending--;
						}
					},
					onUpdate: partialResult => {
						if (!accepting) return;
						updates.push({
							type: "tool_execution_update",
							toolCallId: prepared.call.id,
							toolName: prepared.call.name,
							args,
							partialResult,
						});
					},
				},
				args,
			);
		} finally {
			nestedScope.abort();
			await nestedTail;
			accepting = false;
			await updates.drain();
		}

		resultText = result.content;
		isError = result.isError === true;
		explicitIsError = result.isError;
		resultDetails = result.details;
		terminate = terminate || result.terminate === true;
		executed = true;
	}
	accepting = false;
	const context = {
		toolCall: prepared.call,
		args,
		result: resultText,
		isError,
		iteration,
	};
	const after = options.hooks?.afterToolCall
		? await runCancellableHook("after tool call", signal, hookSignal =>
				options.hooks?.afterToolCall?.(context, hookSignal),
			)
		: undefined;
	if (after?.content !== undefined) resultText = after.content;
	if (after?.isError !== undefined) {
		isError = after.isError;
		explicitIsError = after.isError;
	}
	if (executed)
		options.onToolEvidence?.({
			toolName: prepared.call.name,
			command: typeof args.command === "string" ? args.command : undefined,
			isError,
			mutation: resultDetails?.mutation as
				| import("../../contracts/messages.ts").MutationReceipt
				| undefined,
		});
	await emit({
		type: "tool_call_end",
		toolName: prepared.call.name,
		toolCallId: prepared.call.id,
		result: resultText,
		isError,
	});
	await emit({
		type: "tool_execution_end",
		toolCallId: prepared.call.id,
		toolName: prepared.call.name,
		result: resultText,
		isError,
	});
	return {
		message: createToolResultMessage(
			prepared.call.id,
			prepared.call.name,
			resultText,
			explicitIsError,
			resultDetails,
		),
		terminate: after?.terminate ?? terminate,
		executed,
		toolCallId: prepared.call.id,
		nested,
	};
}
