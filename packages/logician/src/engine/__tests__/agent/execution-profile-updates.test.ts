import { expect, test } from "bun:test";
import { AgentSession } from "../../agent/agent-session.ts";
import { FakeBackend, textResponse } from "../fake-backend.ts";

test("execution profile and continuation updates apply at the next session turn", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const backend = new FakeBackend([
		async () => {
			entered.resolve();
			await release.promise;
			return { ...textResponse("partial Auto"), stopReason: "length" };
		},
		() => textResponse("Auto finished"),
		() => ({ ...textResponse("partial Minimal"), stopReason: "length" }),
		() => ({
			...textResponse("partial continuation-off"),
			stopReason: "length",
		}),
	]);
	const session = new AgentSession({
		backend,
		maxIterations: 3,
		config: {
			model: "fake",
			baseUrl: "http://fake",
			executionProfile: "autonomous",
			continuationEnabled: true,
			proactiveCompactionEnabled: false,
			runtimeHooksEnabled: false,
			tools: [
				{
					name: "noop",
					description: "test",
					parameters: { type: "object" },
					execute: async () => "ok",
				},
			],
		},
	});
	const first = session.prompt("first task");
	await entered.promise;
	session.configure({ executionProfile: "minimal" });
	release.resolve();
	await first;
	expect(backend.calls).toBe(2);
	expect(session.messages.at(-1)?.content).toBe("Auto finished");
	await session.prompt("second task");
	expect(backend.calls).toBe(3);
	expect(session.messages.at(-1)?.content).toBe("partial Minimal");
	session.configure({
		executionProfile: "autonomous",
		continuationEnabled: false,
	});
	await session.prompt("third task");
	expect(backend.calls).toBe(4);
	expect(session.messages.at(-1)?.content).toBe("partial continuation-off");
});
