import type { ToolCall } from "../../contracts/messages.ts";
import { CancellationScope } from "../../lifecycle/cancellation-scope.ts";
import type { PermissionPolicy } from "../../tools/permissions.ts";
import type { ToolRegistry } from "../../tools/registry.ts";
import type { Emit, OnPermissionRequest } from "./types.ts";

const PERMISSION_DENIED_PREFIX = "Tool call denied";
/**
 * Gate a single prepared call behind the permission engine. Returns denial
 * text to short-circuit execution, or undefined to let it proceed.
 *
 * "ask" verdicts need `onPermissionRequest` to resolve interactively; with no
 * handler wired up (e.g. headless run) an "ask" fails closed as a denial
 * rather than silently executing.
 */
export async function evaluatePermission(
	permissions: PermissionPolicy,
	onPermissionRequest: OnPermissionRequest | undefined,
	call: ToolCall,
	args: Record<string, unknown>,
	tool: ReturnType<ToolRegistry["get"]>,
	emit: Emit,
	signal?: AbortSignal,
): Promise<string | undefined> {
	const verdict = permissions.evaluate(call, args, tool);
	if (verdict.decision === "allow") {
		await emit({
			type: "tool_permission_decision",
			toolCallId: call.id,
			toolName: call.name,
			decision: "allow",
			source: verdict.source,
		});
		return undefined;
	}
	if (verdict.decision === "deny") {
		await emit({
			type: "tool_permission_decision",
			toolCallId: call.id,
			toolName: call.name,
			decision: "deny",
			source: verdict.source,
		});
		return `${PERMISSION_DENIED_PREFIX}: ${verdict.reason ?? `"${call.name}" is not permitted in the current mode.`}`;
	}

	// decision === "ask"
	if (!onPermissionRequest) {
		await emit({
			type: "tool_permission_decision",
			toolCallId: call.id,
			toolName: call.name,
			decision: "deny",
			source: "fail_closed",
		});
		return `${PERMISSION_DENIED_PREFIX}: "${call.name}" requires approval, but no interactive handler is available.`;
	}
	const scope = new CancellationScope({
		operation: "permission approval",
		parent: signal,
	});
	let answer: "allow" | "deny" | "always";
	try {
		answer = await scope.run(async approvalSignal => {
			await emit({
				type: "tool_permission_request",
				toolCallId: call.id,
				toolName: call.name,
				args: JSON.stringify(args),
			});
			approvalSignal.throwIfAborted();
			return onPermissionRequest(
				{
					toolName: call.name,
					toolCallId: call.id,
					args,
				},
				approvalSignal,
			);
		});
	} catch (error) {
		// Preparation records cancellation without counting it as a policy denial.
		if (signal?.aborted) return undefined;
		throw error;
	}
	if (signal?.aborted) return undefined;
	if (answer !== "allow" && answer !== "always" && answer !== "deny") {
		await emit({
			type: "tool_permission_decision",
			toolCallId: call.id,
			toolName: call.name,
			decision: "deny",
			source: "fail_closed",
		});
		return `${PERMISSION_DENIED_PREFIX}: approval handler returned an invalid decision.`;
	}
	if (answer === "deny") {
		await emit({
			type: "tool_permission_decision",
			toolCallId: call.id,
			toolName: call.name,
			decision: "deny",
			source: "user",
		});
		return `${PERMISSION_DENIED_PREFIX}: the user denied "${call.name}".`;
	}
	if (answer === "always") permissions.addSessionAllow(call.name, args);
	await emit({
		type: "tool_permission_decision",
		toolCallId: call.id,
		toolName: call.name,
		decision: answer,
		source: "user",
	});
	return undefined;
}
