import { record as isRecord } from "../../engine/extensions/reducers.ts";
import type {
	HookEventType,
	HookExecutionResult,
	LoadedHook,
} from "./types.ts";

/**
 * Parse a command hook's stdout into a result: a whole JSON document first,
 * then per-line JSONL control records, then unparseable text as plain context.
 *
 * parseHookResponse('{"decision":"block","reason":"nope"}').decision // "block"
 */
export function parseHookResponse(rawOutput: string): HookExecutionResult {
	const result = { ...emptyHookResult(), raw_output: rawOutput };
	const trimmedOutput = rawOutput.trim();
	if (!trimmedOutput) return result;
	try {
		const data = JSON.parse(trimmedOutput);
		if (!isRecord(data)) return result;
		applyHookResponseObject(result, data);
		return result;
	} catch (_e: unknown) {
		// Some hooks emit JSONL control records.
	}

	const lines = trimmedOutput.split(/\r?\n/);
	const plainLines: string[] = [];
	let parsedJsonLine = false;
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed || !/^[{[]/.test(trimmed)) {
			plainLines.push(line);
			continue;
		}
		try {
			const data = JSON.parse(trimmed);
			if (!isRecord(data)) {
				plainLines.push(line);
				continue;
			}
			parsedJsonLine = true;
			applyHookResponseObject(result, data);
		} catch (_e: unknown) {
			plainLines.push(line);
		}
	}

	if (parsedJsonLine) {
		const plainText = plainLines.join("\n").trim();
		if (plainText) result.additional_contexts.push(plainText);
		return result;
	}

	result.additional_contexts.push(trimmedOutput);
	return result;
}

/**
 * Fold one JSON control record into `result`, accepting both snake_case and
 * camelCase spellings so a hook written for either convention is honored.
 */
export function applyHookResponseObject(
	result: HookExecutionResult,
	data: Record<string, unknown>,
): void {
	if (typeof data.continue === "boolean") result.continue = data.continue;
	if (typeof data.stopReason === "string") result.stop_reason = data.stopReason;
	const hookSpecific = data.hookSpecificOutput;
	if (isRecord(hookSpecific)) {
		const eventName = hookSpecific.hookEventName;
		pushContextValues(result, hookSpecific.additionalContext);
		pushContextValues(result, hookSpecific.additional_context);
		if (eventName === "SessionStart") {
			if (typeof hookSpecific.initialUserMessage === "string")
				result.initial_user_message = hookSpecific.initialUserMessage;
			if (Array.isArray(hookSpecific.watchPaths))
				result.watch_paths.push(
					...hookSpecific.watchPaths.filter(
						(p: unknown): p is string => typeof p === "string",
					),
				);
		}
		if (eventName === "PreToolUse") {
			if (isRecord(hookSpecific.updatedInput))
				result.updated_input = hookSpecific.updatedInput;
			const decision = hookSpecific.permissionDecision;
			if (decision === "allow" || decision === "deny" || decision === "ask") {
				result.permission_decision = decision;
				if (typeof hookSpecific.permissionDecisionReason === "string")
					result.permission_reason = hookSpecific.permissionDecisionReason;
			}
		}
		const decision = hookSpecific.decision;
		if (decision === "block" || decision === "approve") {
			result.decision = decision;
			if (typeof hookSpecific.reason === "string") {
				result.reason = hookSpecific.reason;
				if (decision === "block")
					result.additional_contexts.push(hookSpecific.reason);
			}
		}
	}

	pushContextValues(result, data.additional_context);
	pushContextValues(result, data.additionalContext);
	if (typeof data.initial_user_message === "string")
		result.initial_user_message = data.initial_user_message;
	if (typeof data.initialUserMessage === "string")
		result.initial_user_message = data.initialUserMessage;
	pushWatchPaths(result, data.watch_paths);
	pushWatchPaths(result, data.watchPaths);

	if (data.decision === "block" || data.decision === "approve") {
		result.decision = data.decision;
		if (typeof data.reason === "string") {
			result.reason = data.reason;
			if (data.decision === "block")
				result.additional_contexts.push(data.reason);
		}
	}
	if (
		(data.decision === "deny" ||
			data.permissionDecision === "deny" ||
			data.permission_decision === "deny") &&
		(typeof data.reason === "string" ||
			typeof data.permissionDecisionReason === "string" ||
			typeof data.permission_reason === "string")
	) {
		const reason = String(
			data.reason || data.permissionDecisionReason || data.permission_reason,
		);
		result.permission_decision = "deny";
		result.permission_reason = result.permission_reason || reason;
	}
}

/** Append a string, or every string in an array, as additional context. */
export function pushContextValues(
	result: HookExecutionResult,
	value: unknown,
): void {
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed) result.additional_contexts.push(trimmed);
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) pushContextValues(result, item);
	}
}

/** Append the string entries of a watch-paths value; ignore non-arrays. */
export function pushWatchPaths(
	result: HookExecutionResult,
	value: unknown,
): void {
	if (!Array.isArray(value)) return;
	result.watch_paths.push(
		...value.filter((item): item is string => typeof item === "string"),
	);
}

/**
 * Serialize the stdin payload a command hook receives, carrying only the fields
 * that are meaningful for eventType.
 *
 * buildHookInput("PreToolUse", { tool_name: "bash", tool_input: { command: "ls" } })
 */
export function buildHookInput(
	eventType: HookEventType,
	payload: Record<string, unknown>,
): string {
	const data: Record<string, unknown> = {
		session_id: payload.session_id || "",
		transcript_path: payload.transcript_path || "",
		cwd: payload.cwd || process.cwd(),
		hook_event_name: eventType,
	};
	if (eventType === "SessionStart")
		data.source = String(payload.source || "startup").toLowerCase();
	if (eventType === "SessionEnd")
		data.reason = String(payload.reason || "other");
	if (eventType === "UserPromptSubmit" && payload.prompt !== undefined)
		data.prompt = payload.prompt;
	if (
		(eventType === "PreToolUse" ||
			eventType === "PostToolUse" ||
			eventType === "PostToolUseFailure") &&
		payload.tool_name !== undefined
	)
		data.tool_name = payload.tool_name;
	if (
		(eventType === "PreToolUse" ||
			eventType === "PostToolUse" ||
			eventType === "PostToolUseFailure") &&
		payload.tool_input !== undefined
	)
		data.tool_input = payload.tool_input;
	if (payload.tool_use_id !== undefined) data.tool_use_id = payload.tool_use_id;
	if (eventType === "PostToolUse" && payload.tool_response !== undefined)
		data.tool_response = payload.tool_response;
	if (eventType === "PostToolUseFailure" && payload.tool_error !== undefined) {
		data.error = payload.tool_error;
		data.tool_error = payload.tool_error;
	}
	if (eventType === "PreCompact" || eventType === "PostCompact") {
		data.trigger = payload.trigger ?? "auto";
		if (eventType === "PreCompact")
			data.custom_instructions = payload.custom_instructions ?? "";
		else data.compact_summary = payload.compact_summary ?? "";
	}
	if (eventType === "Stop") {
		data.stop_hook_active = Boolean(payload.stop_hook_active);
		data.last_assistant_message = payload.last_assistant_message ?? "";
	}
	return JSON.stringify(data);
}

/** Resolve an event name to a known HookEventType, case-insensitively; null when unknown. */
export function parseHookEventType(value: string): HookEventType | null {
	const clean = value.trim().toLowerCase();
	const events: HookEventType[] = [
		"SessionStart",
		"SessionEnd",
		"Stop",
		"UserPromptSubmit",
		"PreToolUse",
		"PostToolUse",
		"PostToolUseFailure",
		"PreCompact",
		"PostCompact",
	];
	return events.find(event => event.toLowerCase() === clean) || null;
}

/**
 * Fold one hook's result into the accumulated result. A block decision and a
 * deny outrank ask/allow, and any single `continue: false` stops the turn.
 */
export function mergeHookResult(
	target: HookExecutionResult,
	source: HookExecutionResult | null,
): void {
	if (!source) return;
	target.errors.push(...source.errors);
	target.additional_contexts.push(...source.additional_contexts);
	target.context_messages.push(...source.context_messages);
	if (!target.initial_user_message && source.initial_user_message)
		target.initial_user_message = source.initial_user_message;
	target.watch_paths.push(...source.watch_paths);
	if (source.raw_output) target.raw_output = source.raw_output;
	if (source.updated_input) target.updated_input = source.updated_input;
	if (source.continue === false) {
		target.continue = false;
		target.stop_reason = source.stop_reason;
	}
	if (source.decision === "block") {
		target.decision = "block";
		target.reason = source.reason;
	} else if (!target.decision && source.decision) {
		target.decision = source.decision;
		target.reason = source.reason;
	}
	if (source.permission_decision) {
		const rank = { deny: 2, ask: 1, allow: 0 } as const;
		const current = target.permission_decision;
		if (!current || rank[source.permission_decision] > rank[current]) {
			target.permission_decision = source.permission_decision;
			target.permission_reason = source.permission_reason;
		}
	}
}

/** Fresh result with empty collections: the seed hooks accumulate into. */
export function emptyHookResult(): HookExecutionResult {
	return {
		errors: [],
		additional_contexts: [],
		context_messages: [],
		initial_user_message: null,
		watch_paths: [],
		raw_output: "",
	};
}

/**
 * Attribute bare additional contexts to the hook that produced them, so context
 * surfaced in the session names its originating plugin.
 */
export function withHookMetadata(
	hook: LoadedHook,
	result: HookExecutionResult | null,
): HookExecutionResult | null {
	if (!result) return null;
	if (!result.context_messages.length && result.additional_contexts.length) {
		result.context_messages = result.additional_contexts.map(content => ({
			plugin_id: hook.pluginId,
			plugin_name: hook.pluginName,
			matcher: hook.definition.matcher || "",
			content,
		}));
	}
	return result;
}

/**
 * Whether a hook matcher selects `source`. An absent pattern and "*" match
 * everything; otherwise the pattern is a case-insensitive regex tested against
 * the whole source and against each |-separated part of it.
 */
export function matcherMatches(
	pattern: string | undefined,
	source: string,
): boolean {
	if (!pattern) return true;
	const clean = pattern.trim();
	const sourceClean = source.trim();
	if (clean === "*" || !sourceClean) return true;
	const sourceParts = sourceClean.split("|").map(s => s.trim());
	try {
		const regex = new RegExp(clean, "i");
		if (regex.test(sourceClean)) return true;
		if (sourceParts.some(part => regex.test(part))) return true;
	} catch (_e: unknown) {
		return false;
	}
	return false;
}
