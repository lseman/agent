import { test } from "bun:test";
import assert from "node:assert/strict";
import { AgentSession } from "../../agent/agent-session.ts";
import { FakeBackend, textResponse } from "../fake-backend.ts";

for (const initial of ["autonomous", "minimal"] as const) {
	test(`changing ${initial} while inference waits applies to the next submitted turn`, async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const truncated = () => ({
			...textResponse("Partial response"),
			stopReason: "length" as const,
		});
		const completed = () => textResponse("Finished");
		const backend = new FakeBackend([
			async () => {
				entered.resolve();
				await release.promise;
				return truncated();
			},
			...(initial === "autonomous"
				? [completed, truncated]
				: [truncated, completed]),
		]);
		const session = new AgentSession({
			backend,
			maxIterations: 5,
			config: {
				baseUrl: "http://fake",
				model: "fake",
				executionProfile: initial,
				continuationEnabled: true,
				proactiveCompactionEnabled: false,
				runtimeHooksEnabled: false,
				autoRetryEnabled: false,
				tools: [
					{
						name: "noop",
						description: "No operation",
						parameters: { type: "object", properties: {} },
						execute: async () => "ok",
					},
				],
			},
		});
		const first = session.prompt("first");
		await entered.promise;
		session.configure({
			executionProfile: initial === "autonomous" ? "minimal" : "autonomous",
		});
		release.resolve();
		await first;
		assert.equal(backend.calls, initial === "autonomous" ? 2 : 1);
		await session.prompt("second");
		assert.equal(backend.calls, 3);
		assert.equal(session.phase, "idle");
	});
}
