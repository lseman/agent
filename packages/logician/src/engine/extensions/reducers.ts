import type { ExtensionEvent } from "./types.ts";

/** Narrow to a plain object: null and arrays are excluded, so config walks stay safe. */
export function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Per-event reducers; observer return values never influence execution. */
export function reduceExtensionResult(
	event: ExtensionEvent,
	previous: Record<string, unknown>,
	value: unknown,
): Record<string, unknown> {
	if (value === undefined) return previous;
	const transforms = [
		"tool_call",
		"tool_result",
		"context",
		"before_agent_start",
		"before_provider_request",
	];
	if (!transforms.includes(event.type)) return previous;
	if (!record(value))
		throw new TypeError(`${event.type} must return an object or undefined`);
	const fields: Record<string, string[]> = {
		tool_call: ["block", "reason", "args", "content", "isError"],
		tool_result: ["content", "isError", "terminate"],
		context: ["messages"],
		before_agent_start: ["messages", "systemPrompt"],
		before_provider_request: [
			"headers",
			"timeoutMs",
			"maxRetries",
			"cacheRetention",
			"metadata",
			"transport",
		],
	};
	if (Object.keys(value).some(key => !fields[event.type]?.includes(key)))
		throw new TypeError(`Unsupported ${event.type} result fields`);
	for (const key of ["block", "isError", "terminate", "cancel"]) {
		if (value[key] !== undefined && typeof value[key] !== "boolean")
			throw new TypeError(`Invalid hook ${key}`);
	}
	for (const key of ["content", "reason", "systemPrompt", "summary"]) {
		if (value[key] !== undefined && typeof value[key] !== "string")
			throw new TypeError(`Invalid hook ${key}`);
	}
	if (value.args !== undefined && !record(value.args))
		throw new TypeError("Invalid hook args");
	if (
		value.messages !== undefined &&
		(!Array.isArray(value.messages) ||
			value.messages.some(
				message => !record(message) || typeof message.role !== "string",
			))
	)
		throw new TypeError("Invalid hook messages");
	if (event.type === "before_provider_request") {
		if (
			value.headers !== undefined &&
			(!record(value.headers) ||
				Object.values(value.headers).some(
					header => header !== undefined && typeof header !== "string",
				))
		)
			throw new TypeError("Invalid hook headers");
		for (const key of ["timeoutMs", "maxRetries"])
			if (
				value[key] !== undefined &&
				(typeof value[key] !== "number" ||
					!Number.isFinite(value[key]) ||
					value[key] < 0)
			)
				throw new TypeError(`Invalid hook ${key}`);
		for (const key of ["cacheRetention", "transport"])
			if (value[key] !== undefined && typeof value[key] !== "string")
				throw new TypeError(`Invalid hook ${key}`);
		if (value.metadata !== undefined && !record(value.metadata))
			throw new TypeError("Invalid hook metadata");
	}
	const defined = Object.fromEntries(
		Object.entries(value).filter(([, item]) => item !== undefined),
	);
	const result = { ...previous, ...defined };
	if (event.type === "tool_call") {
		if (value.args !== undefined) {
			event.input = value.args;
			event.context.tool_input = value.args;
		}
		result.block = previous.block === true || value.block === true;
	} else if (event.type === "tool_result") {
		if (value.content !== undefined)
			event.content = event.context.tool_result = value.content;
		if (value.isError !== undefined)
			event.isError = event.context.is_error = value.isError;
		result.terminate = previous.terminate === true || value.terminate === true;
	} else if (event.type === "context" && value.messages !== undefined) {
		event.context.messages = value.messages;
	} else if (event.type === "before_agent_start") {
		if (Array.isArray(value.messages)) {
			result.messages = [
				...(Array.isArray(previous.messages) ? previous.messages : []),
				...value.messages,
			];
			event.context.messages = [
				...(Array.isArray(event.context.messages)
					? event.context.messages
					: []),
				...value.messages,
			];
		}
		if (value.systemPrompt !== undefined)
			event.context.systemPrompt = value.systemPrompt;
	} else if (event.type === "before_provider_request") {
		for (const key of ["headers", "metadata"]) {
			if (record(value[key]))
				result[key] = {
					...(record(previous[key]) ? previous[key] : {}),
					...value[key],
				};
		}
		Object.assign(event.context, result);
	}
	return result;
}
