import type { ToolCall } from "../../contracts/messages.ts";
import { runCancellableHook } from "../hooks.ts";
import type { ToolBatchControllerOptions } from "./types.ts";

/** Return a denial reason for preflight. Cancellation is handled by the batch. */
export async function evaluatePermission(
	options: ToolBatchControllerOptions,
	call: ToolCall,
	args: Record<string, unknown>,
): Promise<string | undefined> {
	const { permissions, onPermissionRequest, registry, emit, signal } = options;
	if (!permissions || signal?.aborted) return;
	const identity = { toolName: call.name, toolCallId: call.id };
	const verdict = permissions.evaluate(call, args, registry.get(call.name));
	if (verdict.decision !== "ask") {
		await emit({
			type: "tool_permission_decision",
			...identity,
			decision: verdict.decision,
			source: verdict.source,
		});
		if (verdict.decision === "deny")
			return `Tool call denied: ${verdict.reason ?? `"${call.name}" is not permitted in the current mode.`}`;
		return;
	}
	const answer = onPermissionRequest
		? await runCancellableHook(
				"permission approval",
				signal,
				async approvalSignal => {
					await emit({
						type: "tool_permission_request",
						...identity,
						args: JSON.stringify(args),
					});
					approvalSignal.throwIfAborted();
					return onPermissionRequest({ ...identity, args }, approvalSignal);
				},
			)
		: undefined;
	if (signal?.aborted) return;
	if (answer !== "allow" && answer !== "always" && answer !== "deny") {
		await emit({
			type: "tool_permission_decision",
			...identity,
			decision: "deny",
			source: "fail_closed",
		});
		return onPermissionRequest
			? "Tool call denied: approval handler returned an invalid decision."
			: `Tool call denied: "${call.name}" requires approval, but no interactive handler is available.`;
	}
	if (answer === "always") permissions.addSessionAllow(call.name, args);
	await emit({
		type: "tool_permission_decision",
		...identity,
		decision: answer,
		source: "user",
	});
	if (answer === "deny")
		return `Tool call denied: the user denied "${call.name}".`;
}
