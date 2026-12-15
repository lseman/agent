import { expect, test } from "bun:test";
import type { Tool } from "../../contracts/messages.ts";
import { runAgentLoop } from "../../execution/agent-loop.ts";
import type {
	AgentLoopConfig,
	NextTurnConfig,
} from "../../execution/config.ts";
import { FakeBackend, textResponse } from "../fake-backend.ts";

test("next-turn refresh changes request settings while preserving run limits and completion callbacks", async () => {
	const tool: Tool = {
		name: "noop",
		description: "noop",
		parameters: {},
		execute: async () => "ok",
	};
	let completed = 0;
	let redirected = 0;
	const backend = new FakeBackend([
		() => ({
			content: "working",
			toolCalls: [{ id: "one", name: "noop", arguments: "{}" }],
			stopReason: "stop",
		}),
		(_messages, options) => {
			expect(options.temperature).toBe(0.25);
			return textResponse("done");
		},
	]);
	// A wider host object is structurally assignable; the refresh seam must still filter it.
	const patch = {
		temperature: 0.25,
		maxIterations: 0,
		executionProfile: "autonomous",
		runBudget: { maxProviderCalls: 0 },
		onContextUpdated: () => {
			redirected++;
		},
	};
	const refresh: NextTurnConfig = patch;
	const config: AgentLoopConfig = {
		backend,
		tools: [tool],
		model: "fake",
		executionProfile: "minimal",
		maxIterations: 3,
		refreshNextTurnConfig: () => refresh,
		onContextUpdated: () => {
			completed++;
		},
	};
	const messages = await runAgentLoop(
		{ messages: [], tools: [tool] },
		[{ role: "user", content: "work" }],
		config,
		() => {},
	);
	expect(backend.calls).toBe(2);
	expect(messages.some(message => message.content === "done")).toBe(true);
	expect(completed).toBeGreaterThan(0);
	expect(redirected).toBe(0);
	expect(config.temperature).toBeUndefined();
});
