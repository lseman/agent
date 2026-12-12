import { expect, test } from "bun:test";
import type { AgentEvent } from "../../contracts/messages.ts";
import {
	type RunAgentLoopConfig,
	runAgentLoop,
} from "../../execution/agent-loop.ts";
import { OutputGuard } from "../../guards/output-guard.ts";
import { BackendError } from "../../providers/backend.ts";
import { FakeBackend, textResponse } from "../fake-backend.ts";

function config(backend: FakeBackend): RunAgentLoopConfig {
	return {
		baseUrl: "http://fake",
		model: "fake",
		executionProfile: "minimal",
		tools: [],
		backend,
		maxIterations: 1,
		outputGuard: new OutputGuard({ retryBaseDelayMs: 0 }),
	} as unknown as RunAgentLoopConfig;
}

for (const synchronous of [false, true]) {
	test(`${synchronous ? "throwing" : "rejecting"} streaming sink never retries inference`, async () => {
		const failure = new BackendError({
			category: "transient",
			message: "sink failed",
		});
		const pending = Promise.withResolvers<void>();
		const ready = Promise.withResolvers<void>();
		let completed = false;
		const backend = new FakeBackend([
			async (_messages, options) => {
				// Queue pending delivery before the failure; later callbacks are closed.
				options.callbacks?.onDelta?.("two");
				options.callbacks?.onDelta?.("one");
				ready.resolve();
				// Allow rejected deliveries to settle before generation finishes.
				await new Promise(resolve => setTimeout(resolve, 0));
				return textResponse("one two");
			},
		]);
		const events: AgentEvent[] = [];
		const run = runAgentLoop(
			{ messages: [] },
			[{ role: "user", content: "hello" }],
			config(backend),
			event => {
				events.push(event);
				if (event.type !== "text_delta") return;
				if (event.delta === "one") {
					if (synchronous) throw failure;
					return Promise.reject(failure);
				}
				return pending.promise.then(() => {
					completed = true;
				});
			},
		);
		const rejection = run.then(
			() => {
				throw new Error("Expected sink rejection");
			},
			error => error,
		);
		await ready.promise;
		pending.resolve();
		expect(await rejection).toBe(failure);
		expect(completed).toBe(true);
		expect(backend.calls).toBe(1);
		expect(events.some(event => event.type === "agent_retry_start")).toBe(
			false,
		);
	});
}

test("provider failures drain pending deltas before the terminal outcome", async () => {
	const delivered = Promise.withResolvers<void>();
	const ready = Promise.withResolvers<void>();
	const backend = new FakeBackend([
		async (_messages, options) => {
			options.callbacks?.onDelta?.("partial");
			ready.resolve();
			throw new BackendError({
				category: "client",
				message: "provider failed",
			});
		},
	]);
	let deltaSettled = false;
	const run = runAgentLoop(
		{ messages: [] },
		[{ role: "user", content: "hello" }],
		config(backend),
		event => {
			if (event.type === "text_delta")
				return delivered.promise.then(() => {
					deltaSettled = true;
				});
			if (event.type === "agent_end") expect(deltaSettled).toBe(true);
		},
	);
	await ready.promise;
	delivered.resolve();
	await run;
	expect(deltaSettled).toBe(true);
	expect(backend.calls).toBe(1);
});
