import type { Message } from "../../contracts/messages.ts";
import { createToolResultMessage } from "../../providers/messages.ts";
import { runCancellableHook } from "../hooks.ts";
import { evaluatePermission } from "./permissions.ts";
import {
	CANCELLED_TOOL_RESULT,
	type PreparedToolPlan,
	type ToolBatchControllerOptions,
	type ToolBatchResult,
} from "./types.ts";
export async function rejectTruncatedToolCalls(
	options: ToolBatchControllerOptions,
): Promise<ToolBatchResult> {
	const { toolCalls, registry, emit } = options;
	const messages: Message[] = [];
	for (const call of toolCalls) {
		const prepared = registry.prepare(call);
		await emit({
			type: "tool_execution_start",
			toolCallId: prepared.call.id,
			toolName: prepared.call.name,
			args: prepared.args,
		});
		const text =
			call.name === "write"
				? `Tool call "${call.name}" was not executed because the assistant response hit the output token limit; its arguments may be truncated. ` +
					"The content is too large for a single call. Split it into smaller chunks and use write with append: true repeatedly (same path, in order) instead of retrying write with the full content."
				: `Tool call "${call.name}" was not executed because the assistant response hit the output token limit; its arguments may be truncated. Re-issue the tool call with complete arguments.`;
		await emit({
			type: "tool_call_end",
			toolName: call.name,
			toolCallId: call.id,
			result: text,
			isError: true,
		});
		await emit({
			type: "tool_execution_end",
			toolCallId: call.id,
			toolName: call.name,
			result: text,
			isError: true,
		});
		messages.push(createToolResultMessage(call.id, call.name, text, true));
	}
	return {
		messages,
		terminated: false,
		executedToolCallIds: [],
		permissionDenials: 0,
	};
}

export async function prepareToolCalls(
	options: ToolBatchControllerOptions,
): Promise<PreparedToolPlan[]> {
	const { toolCalls, registry, iteration, signal, emit } = options;
	const plans: PreparedToolPlan[] = [];
	for (const toolCall of toolCalls) {
		const prepared = registry.prepare(toolCall);
		const context = { toolCall: prepared.call, args: prepared.args, iteration };
		const before =
			signal?.aborted ||
			prepared.error !== undefined ||
			!options.hooks?.beforeToolCall
				? undefined
				: await runCancellableHook("before tool call", signal, hookSignal =>
						options.hooks?.beforeToolCall?.(context, hookSignal),
					);
		const args = before?.args ?? prepared.args;
		await emit({
			type: "tool_execution_start",
			toolCallId: prepared.call.id,
			toolName: prepared.call.name,
			args,
		});

		let permissionDenial: string | undefined;
		if (
			!signal?.aborted &&
			prepared.error === undefined &&
			before?.content === undefined &&
			options.permissions
		) {
			permissionDenial = await evaluatePermission(
				options.permissions,
				options.onPermissionRequest,
				prepared.call,
				args,
				registry.get(prepared.call.name),
				emit,
				signal,
			);
		}

		const immediateContent =
			before?.content ??
			prepared.error ??
			permissionDenial ??
			(signal?.aborted ? CANCELLED_TOOL_RESULT : undefined);
		plans.push({
			prepared,
			args,
			immediateContent,
			immediateError:
				before?.isError === true ||
				prepared.error !== undefined ||
				permissionDenial !== undefined ||
				immediateContent === CANCELLED_TOOL_RESULT,
			permissionDenied: permissionDenial !== undefined,
		});
	}

	return plans;
}
