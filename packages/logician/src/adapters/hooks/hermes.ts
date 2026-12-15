import { record } from "../../engine/extensions/reducers.ts";
import { emptyHookResult, parseHookResponse } from "./protocol.ts";
import type { HookExecutionResult, LoadedHook } from "./types.ts";

/**
 * Translate Logician tool names into the names a Hermes hook matches on, so one
 * configuration works across both ecosystems.
 */
export function compatibilityMatcherValue(
	hook: LoadedHook,
	source: string,
): string {
	if (hook.ecosystem !== "hermes") return source;
	const aliases: Record<string, string> = {
		Bash: "terminal",
		Read: "read_file",
		Write: "write_file",
		Edit: "patch",
		Grep: "search_files",
	};
	return source
		.split("|")
		.map(name => aliases[name] ?? name)
		.join("|");
}

/** Reshape the standard hook input into the envelope a Hermes hook expects. */
export function buildCompatibilityInput(
	hook: LoadedHook,
	input: string,
): string {
	if (hook.ecosystem !== "hermes") return input;
	const data = JSON.parse(input) as Record<string, unknown>;
	return JSON.stringify({
		hook_event_name: hook.originalEvent,
		session_id: data.session_id,
		cwd: data.cwd,
		tool_name:
			typeof data.tool_name === "string"
				? compatibilityMatcherValue(hook, data.tool_name)
				: null,
		tool_input: data.tool_input ?? null,
		extra: { ...data, tool_call_id: data.tool_use_id },
		profile: "default",
	});
}

/**
 * Map a Hermes decision (approve/block/modify) onto the shared result shape.
 * An unrecognized decision throws rather than silently allowing the action.
 */
export function parseCompatibilityResponse(
	hook: LoadedHook,
	raw: string,
): HookExecutionResult {
	if (hook.ecosystem !== "hermes") return parseHookResponse(raw);
	const result = emptyHookResult();
	if (!raw.trim()) return result;
	const data: unknown = JSON.parse(raw);
	if (!record(data))
		throw new TypeError("Hermes hook response must be an object");
	if (data.action === "approve") {
		result.permission_decision = "ask";
		result.permission_reason =
			typeof data.message === "string"
				? data.message
				: "Hook requested approval";
	} else if (data.action === "block" || data.decision === "block") {
		result.permission_decision = "deny";
		result.permission_reason = String(
			data.message ?? data.reason ?? "Blocked by Hermes hook",
		);
	} else if (data.action === "modify" || data.decision === "modify") {
		const input = data.args ?? data.tool_input;
		if (!record(input))
			throw new TypeError("Hermes tool_input rewrite must be an object");
		result.updated_input = input;
	} else if (data.action !== undefined || data.decision !== undefined) {
		throw new Error("Unsupported Hermes hook decision");
	}
	if (typeof data.context === "string")
		result.additional_contexts.push(data.context);
	return result;
}
