import { expect, test } from "bun:test";
import { OpenAIChatCompletionsAdapter } from "../../providers/provider-adapter.ts";

test("tool choice serializes reserved directives and specific tool names", () => {
	const adapter = new OpenAIChatCompletionsAdapter();
	for (const choice of ["auto", "none", "required", "read"]) {
		const payload = adapter.buildPayload({
			model: "test",
			messages: [],
			temperature: 0,
			maxTokens: 10,
			thinkingLevel: "off",
			toolChoice: choice,
		});
		expect(payload.tool_choice).toEqual(
			choice === "read"
				? { type: "function", function: { name: "read" } }
				: choice,
		);
	}
});

test("chat-completions adapter owns endpoint and provider-specific payload", () => {
	const adapter = new OpenAIChatCompletionsAdapter();
	const payload = adapter.buildPayload({
		model: "model",
		messages: [{ role: "user", content: "hello" }],
		tools: [{ type: "function", function: { name: "read" } }],
		temperature: 0.2,
		maxTokens: 2048,
		thinkingLevel: "high",
		thinkingFormat: "qwen",
	});

	expect(adapter.endpoint("http://localhost:8080")).toBe(
		"http://localhost:8080/v1/chat/completions",
	);
	expect(payload).toMatchObject({
		model: "model",
		max_tokens: 2048,
		enable_thinking: true,
		reasoning_effort: "high",
		stream: true,
	});
});

test("chat-completions adapter forwards the cache retention hint", () => {
	const adapter = new OpenAIChatCompletionsAdapter();
	const withRetention = adapter.buildPayload({
		model: "model",
		messages: [{ role: "user", content: "hello" }],
		temperature: 0.2,
		maxTokens: 2048,
		thinkingLevel: "off",
		cacheRetention: "25h",
	});
	expect(withRetention).toMatchObject({ prompt_cache_retention: "25h" });

	const without = adapter.buildPayload({
		model: "model",
		messages: [{ role: "user", content: "hello" }],
		temperature: 0.2,
		maxTokens: 2048,
		thinkingLevel: "off",
	});
	expect(without).not.toHaveProperty("prompt_cache_retention");
});

test("chat endpoints accept host roots and versioned API roots with trailing slashes", () => {
	const adapter = new OpenAIChatCompletionsAdapter();
	for (const root of [
		"http://localhost:8080",
		"http://localhost:8080/",
		"http://localhost:8080/v1",
		"http://localhost:8080/v1///",
	]) {
		expect(adapter.endpoint(root)).toBe(
			"http://localhost:8080/v1/chat/completions",
		);
	}
	expect(adapter.endpoint("http://localhost:8080/proxy/v1/")).toBe(
		"http://localhost:8080/proxy/v1/chat/completions",
	);
});
