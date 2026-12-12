import { expect, test } from "bun:test";
import { classifyHttpError } from "../../providers/backend.ts";

test("HTTP error classification preserves authentication and rate-limit precedence", () => {
	for (const status of [401, 403]) {
		const error = classifyHttpError(
			status,
			"Invalid authentication context; maximum context length unavailable",
		);
		expect(error.category).toBe("client");
		expect(error.retryable).toBe(false);
	}
	const limited = classifyHttpError(429, "Context service quota exceeded", "2");
	expect(limited.category).toBe("rate_limit");
	expect(limited.retryAfterMs).toBe(2000);
});

test("context classification requires overflow evidence rather than a generic context mention", () => {
	for (const message of [
		"unknown context field",
		"context service unavailable",
		"n_ctx must be positive",
		"request ID too long",
	]) {
		expect(classifyHttpError(400, message).category).toBe("client");
	}
	for (const message of [
		"context_length_exceeded",
		"maximum context length is 8192",
		"prompt is too long",
		"too many tokens",
		"request exceeds the available context size",
		"exceed_context_size_error",
	]) {
		expect(classifyHttpError(400, message).category).toBe("context_full");
	}
	expect(classifyHttpError(503, "context service unavailable").category).toBe(
		"transient",
	);
	expect(
		classifyHttpError(400, "failed to parse tool call arguments as JSON")
			.category,
	).toBe("poisoned_history");
});
