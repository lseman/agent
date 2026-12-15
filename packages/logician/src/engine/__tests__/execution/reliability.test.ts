import { test } from "bun:test";
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { compactToFit } from "../../context/compaction/engine/index.ts";
import type { AgentEvent, Message } from "../../contracts/messages.ts";
import {
	type RunAgentLoopConfig,
	runAgentLoop,
} from "../../execution/agent-loop.ts";
import { OutputGuard } from "../../guards/output-guard.ts";
import { BackendError } from "../../providers/backend.ts";
import { TtsrManager } from "../../rules/ttsr-manager.ts";
import { FakeBackend, textResponse } from "../fake-backend.ts";

const user = (content: string): Message => ({ role: "user", content });
async function run(
	backend: FakeBackend,
	options: Partial<RunAgentLoopConfig> = {},
	history: Message[] = [],
) {
	const events: AgentEvent[] = [];
	const messages = await runAgentLoop(
		{ systemPrompt: "test", messages: history, tools: options.tools ?? [] },
		[user("prompt")],
		{
			model: "fake",
			systemPrompt: "test",
			tools: [],
			executionProfile: "minimal",
			maxIterations: 4,
			backend,
			...options,
		},
		event => {
			events.push(event);
		},
	);
	return {
		events,
		messages,
		status: events.find(e => e.type === "agent_end")?.status,
	};
}
for (const executionProfile of ["minimal", "autonomous"] as const) {
	test(`${executionProfile} retries blank answers without adding them to history`, async () => {
		const backend = new FakeBackend([
			() => textResponse("  "),
			() => textResponse("recovered"),
		]);
		const result = await run(backend, {
			executionProfile,
			outputGuard: new OutputGuard(),
		});
		assert.equal(backend.calls, 2);
		assert.equal(result.status, "completed");
		assert.deepEqual(
			result.messages.map(m => m.content),
			["prompt", "recovered"],
		);
	});
}
test("empty replies exhaust a bounded budget with and without an output guard", async () => {
	for (const limit of [2, 3]) {
		const backend = new FakeBackend(
			Array.from({ length: limit }, () => () => textResponse("")),
		);
		const result = await run(backend, {
			outputGuard:
				limit === 2 ? new OutputGuard({ maxEmptyResponses: limit }) : null,
		});
		assert.equal(result.status, "failed");
		assert.equal(backend.calls, limit);
		assert.equal(
			result.events.filter(e => e.type === "agent_retry_start").length,
			limit - 1,
		);
	}
});
test("overflow rebuilds transient context from the compacted transcript", async () => {
	const requests: unknown[] = [];
	const backend = new FakeBackend([
		m => {
			requests.push(m);
			throw new BackendError({ category: "context_full", message: "too long" });
		},
		m => {
			requests.push(m);
			return textResponse("done");
		},
	]);
	const result = await run(
		backend,
		{
			contextWindowTokens: 4096,
			outputGuard: new OutputGuard(),
			hooks: {
				transformContext: ({ messages }) => ({
					messages: [...messages, user("transient-marker")],
				}),
			},
		},
		Array.from({ length: 12 }, () => user("x".repeat(2000))),
	);
	assert.equal(result.status, "completed");
	assert.equal(requests.length, 2);
	for (const request of requests)
		assert.equal(JSON.stringify(request).split("transient-marker").length, 2);
	assert.ok(
		JSON.stringify(requests[1]).length < JSON.stringify(requests[0]).length,
	);
	assert.ok(!JSON.stringify(result.messages).includes("transient-marker"));
});
test("automatic compaction rejects an expanding summary", async () => {
	const history = Array.from({ length: 20 }, () => user("hello ".repeat(20)));
	const result = await compactToFit(history, {
		triggerTokens: 1,
		settings: { keepRecentTokens: 100 },
		summarize: async () => "summary ".repeat(1000),
	});
	assert.equal(result.changed, false);
	assert.deepEqual(result.messages, history);
});
test("diagnostics report phases and changes to provider-visible tools", async () => {
	const phases: unknown[] = [],
		changes: unknown[] = [];
	const phase = channel("logician.agent.phase"),
		tools = channel("logician.agent.tools");
	const record = (e: unknown) => phases.push(e),
		track = (e: unknown) => changes.push(e);
	phase.subscribe(record);
	tools.subscribe(track);
	try {
		const backend = new FakeBackend([
			() => ({
				content: "",
				toolCalls: [{ id: "a", name: "noop", arguments: "{}" }],
				stopReason: "stop",
			}),
			() => textResponse("done"),
		]);
		await run(backend, {
			tools: [
				{
					name: "noop",
					description: "noop",
					parameters: { type: "object", properties: {} },
					execute: async () => "ok",
				},
			],
			refreshNextTurnConfig: () => ({ tools: [] }),
		});
		assert.deepEqual(
			phases
				.filter(e => (e as { phase: string }).phase === "checkProviderBudget")
				.map(e => (e as { turnId: string }).turnId),
			["turn_1", "turn_2"],
		);
		assert.ok(
			phases.some(e => {
				const p = e as { phase: string; durationMs: number };
				return p.phase === "requestProviderTurn" && p.durationMs >= 0;
			}),
		);
		assert.deepEqual(
			changes.map(e => (e as { removed: string[] }).removed),
			[[], ["noop"]],
		);
	} finally {
		phase.unsubscribe(record);
		tools.unsubscribe(track);
	}
});

test("a blank reply cannot bypass the run's provider or token limit", async () => {
	for (const runBudget of [{ maxProviderCalls: 1 }, { maxTokens: 5 }]) {
		const backend = new FakeBackend([
			() => ({ ...textResponse(""), usage: { totalTokens: 10 } }),
			() => textResponse("unreachable"),
		]);
		const result = await run(backend, { runBudget });
		assert.equal(result.status, "blocked");
		assert.equal(backend.calls, 1);
	}
});
test("overflow recovery stops when a host compactor reports growth", async () => {
	const backend = new FakeBackend([
		() => {
			throw new BackendError({ category: "context_full", message: "too long" });
		},
	]);
	const result = await run(backend, {
		outputGuard: new OutputGuard(),
		compactContext: async messages => ({
			messages,
			tokensBefore: 100,
			tokensAfter: 120,
			changed: true,
		}),
	});
	assert.equal(result.status, "failed");
	assert.equal(backend.calls, 1);
});

test("provider error retries respect the same call budget as blank replies", async () => {
	const backend = new FakeBackend([
		() => {
			throw new BackendError({ category: "transient", message: "temporary" });
		},
		() => textResponse("unexpected"),
	]);
	const result = await run(backend, {
		runBudget: { maxProviderCalls: 1 },
		outputGuard: new OutputGuard(),
	});
	assert.equal(backend.calls, 1);
	assert.equal(result.status, "blocked");
});

test("stream interruption keeps the prompt and retries with a fresh signal and one rule", async () => {
	const manager = new TtsrManager({ enabled: true, builtinRules: false });
	manager.addRule({
		name: "rewrite",
		path: "test",
		description: "rewrite",
		content: "Try again.",
		scope: ["text"],
		conditions: ["trigger"],
		interruptMode: "always",
	});
	let replay: unknown;
	let aborted: boolean | undefined;
	const backend = new FakeBackend([
		(_, options) => {
			options.callbacks?.onDelta?.("trigger");
			options.signal?.throwIfAborted();
			return textResponse("interrupted");
		},
		(messages, options) => {
			replay = messages;
			aborted = options.signal?.aborted;
			return textResponse("recovered");
		},
	]);
	const result = await run(backend, {
		ttsrManager: manager,
		runBudget: { maxProviderCalls: 2 },
	});
	assert.equal(result.status, "completed");
	assert.equal(aborted, false);
	assert.match(JSON.stringify(replay), /prompt/);
	assert.equal(JSON.stringify(replay).split("Try again.").length, 2);
	assert.equal(backend.calls, 2);
});

test("mixed retries share one budget and report each failed attempt once", async () => {
	const backend = new FakeBackend([
		() => textResponse(""),
		() => {
			throw new BackendError({ category: "transient", message: "temporary" });
		},
		() => textResponse(""),
		() => textResponse("unexpected"),
	]);
	const result = await run(backend, {
		runBudget: { maxProviderCalls: 3 },
		outputGuard: new OutputGuard(),
	});
	assert.equal(result.status, "blocked");
	assert.equal(backend.calls, 3);
	assert.deepEqual(
		result.events.filter(e => e.type === "agent_retry_end").map(e => e.success),
		[false, false],
	);
});

test("overflow and proactive compaction use the active model window and canonical prompt", async () => {
	for (const overflow of [true, false]) {
		const backend = new FakeBackend([
			() => {
				if (overflow)
					throw new BackendError({
						category: "context_full",
						message: "overflow",
					});
				return {
					...textResponse("done"),
					usage: { promptTokens: 3999, completionTokens: 1, totalTokens: 4000 },
				};
			},
			() => textResponse("done"),
		]);
		const targets: unknown[] = [];
		const saved: Message[][] = [];
		const result = await run(
			backend,
			{
				contextWindowTokens: 64000,
				models: [{ name: "small", model: "fake", contextWindow: 4096 }],
				outputGuard: new OutputGuard(),
				hooks: { beforeAgentStart: () => ({ systemPrompt: "custom prompt" }) },
				compactContext: async (messages, options) => {
					targets.push(options.targetTokens);
					return {
						changed: true,
						tokensBefore: 4000,
						tokensAfter: 50,
						messages: messages.slice(-1),
					};
				},
				onContextCompacted: messages => {
					saved.push(messages);
				},
			},
			[user("before".repeat(1000))],
		);
		assert.equal(result.status, "completed");
		assert.deepEqual(targets, [3072]);
		assert.deepEqual(
			saved.map(messages => messages[0]?.content),
			["custom prompt"],
		);
		assert.deepEqual(
			result.events
				.filter(e => e.type === "context_update" && e.compacted)
				.map(e => e.type === "context_update" && e.maxTokens),
			[4096],
		);
	}
});
