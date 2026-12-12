function object(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Fixture contract, not a complete provider schema or arbitrary replay validator. */
export function smokeRequestErrors(
	requests: readonly Record<string, unknown>[],
): string[] {
	const errors: string[] = [];
	for (const [index, request] of requests.entries()) {
		const fail = (reason: string) => {
			errors.push(`request ${index + 1}: ${reason}`);
		};
		if (request.model !== "scripted-harness") fail("unexpected model");
		if (request.stream !== true) fail("streaming disabled");
		if (!Array.isArray(request.messages) || !request.messages.length) {
			fail("missing messages");
			continue;
		}
		const pending = new Set<string>();
		const seen = new Set<string>();
		for (const message of request.messages) {
			if (
				!object(message) ||
				!["system", "user", "assistant", "tool"].includes(String(message.role))
			) {
				fail("invalid message role");
				continue;
			}
			if (
				!(
					message.content === undefined &&
					message.role === "assistant" &&
					Array.isArray(message.tool_calls) &&
					message.tool_calls.length > 0
				) &&
				message.content !== null &&
				typeof message.content !== "string" &&
				!Array.isArray(message.content)
			)
				fail("invalid message content");
			if (message.role === "tool") {
				if (
					typeof message.tool_call_id !== "string" ||
					!pending.delete(message.tool_call_id)
				)
					fail("unmatched or repeated tool result");
			} else if (pending.size) fail("non-tool message before pending results");
			if (message.tool_calls !== undefined) {
				if (
					message.role !== "assistant" ||
					!Array.isArray(message.tool_calls)
				) {
					fail("invalid tool-call container");
					continue;
				}
				for (const call of message.tool_calls) {
					if (
						!object(call) ||
						typeof call.id !== "string" ||
						!call.id ||
						seen.has(call.id) ||
						call.type !== "function" ||
						!object(call.function) ||
						typeof call.function.name !== "string" ||
						!call.function.name ||
						typeof call.function.arguments !== "string"
					) {
						fail("invalid or duplicate tool call");
						continue;
					}
					seen.add(call.id);
					pending.add(call.id);
				}
			}
		}
		if (pending.size) fail("missing tool results");
	}
	if (!requests.length) errors.push("no provider requests");
	return errors;
}
