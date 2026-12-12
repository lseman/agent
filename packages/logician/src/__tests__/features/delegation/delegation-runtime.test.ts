import { test } from "bun:test";
import assert from "node:assert/strict";
import type {
	AgentConfig,
	GenerateOptions,
	LLMBackend,
	LLMResponse,
	Tool,
} from "../../../engine/index.ts";
import {
	BUILTIN_AGENTS,
	createSpawnAgentsTool,
	createSpawnAgentTool,
	createSubagentConcurrencyLimiter,
} from "../../../features/delegation/definitions.ts";
import { runDelegatedAgent } from "../../../features/delegation/runtime.ts";

class FakeBackend implements LLMBackend {
	readonly model = "fake";
	private readonly responses: LLMResponse[];
	constructor(responses: LLMResponse[]) {
		this.responses = [...responses];
	}
	withModel(): LLMBackend {
		return this;
	}
	async generate(
		_messages: Record<string, unknown>[],
		_options?: GenerateOptions,
	): Promise<LLMResponse> {
		return (
			this.responses.shift() ?? {
				content: "done",
				toolCalls: [],
				stopReason: "stop",
			}
		);
	}
	async remote(_messages: Record<string, unknown>[]) {
		return { summary: "[remote compaction not configured]", preserveData: {} };
	}
}

const baseConfig: AgentConfig = {
	baseUrl: "http://test",
	model: "fake",
	systemPrompt: "You are the specialist agent.",
	tools: [],
};

void test("delegated tool-call budgets are shared across the whole run", async () => {
	let executions = 0;
	const tool: Tool = {
		name: "probe",
		description: "probe",
		parameters: { type: "object", properties: {} },
		execute: async () => {
			executions++;
			return "ok";
		},
	};
	const toolCall = (id: string): LLMResponse => ({
		content: "",
		toolCalls: [{ id, name: "probe", arguments: "{}" }],
		stopReason: "stop",
	});
	const result = await runDelegatedAgent({
		task: "Probe twice",
		config: { ...baseConfig, tools: [tool] },
		backend: new FakeBackend([
			toolCall("one"),
			toolCall("two"),
			{
				content: "finished",
				toolCalls: [],
				stopReason: "stop",
			},
		]),
		tools: [tool],
		maxIterations: 3,
		budget: { maxToolCalls: 1 },
		onEvent: () => {},
	});

	assert.equal(executions, 1);
	assert.equal(result.toolCalls, 1);
	assert.equal(result.toolCallsByName.probe, 1);
	assert.equal(result.status, "failed");
});

void test("whole-task deadlines cancel a delegated run", async () => {
	const backend: LLMBackend = {
		model: "slow",
		withModel() {
			return this;
		},
		generate: async (_messages, options = {}) =>
			new Promise<LLMResponse>((_resolve, reject) => {
				const rejectAbort = () =>
					reject(new DOMException("timed out", "AbortError"));
				if (options.signal?.aborted) rejectAbort();
				else
					options.signal?.addEventListener("abort", rejectAbort, {
						once: true,
					});
			}),
		remote: async () => ({
			summary: "[remote compaction not configured]",
			preserveData: {},
		}),
	};
	const result = await runDelegatedAgent({
		task: "Never finishes",
		config: baseConfig,
		backend,
		tools: [],
		maxIterations: 3,
		budget: { timeoutMs: 10 },
		onEvent: () => {},
	});

	assert.equal(result.status, "cancelled");
	assert.ok(result.durationMs < 1_000);
});

void test("subagent progress callbacks emit accumulated output, matching other tool producers", async () => {
	const backend: LLMBackend = {
		model: "streaming",
		withModel() {
			return this;
		},
		generate: async (_messages, options = {}) => {
			options.callbacks?.onTextStart?.();
			options.callbacks?.onDelta?.("I");
			options.callbacks?.onDelta?.(" finished.");
			options.callbacks?.onTextEnd?.();
			return { content: "Task complete.", toolCalls: [], stopReason: "stop" };
		},
		remote: async () => ({
			summary: "[remote compaction not configured]",
			preserveData: {},
		}),
	};
	const tool = createSpawnAgentTool({
		config: () => ({ ...baseConfig, tools: [] }),
		backend,
		agents: () => BUILTIN_AGENTS,
		emit: () => {},
	});
	const updates: string[] = [];
	await tool.execute(
		{ task: "Complete it", agent: "general" },
		{ onUpdate: value => updates.push(value) },
	);

	assert.deepEqual(updates, ["I", "I finished."]);
});

void test("spawn_agents honors maxParallelAgents and preserves its plural API", async () => {
	let active = 0;
	let peak = 0;
	const backend: LLMBackend = {
		model: "concurrent",
		withModel() {
			return this;
		},
		async generate(_messages, options = {}) {
			active++;
			peak = Math.max(peak, active);
			options.callbacks?.onDelta?.("working");
			await new Promise<void>(resolve => setImmediate(resolve));
			active--;
			return { content: "done", toolCalls: [], stopReason: "stop" };
		},
		remote: async () => ({
			summary: "[remote compaction not configured]",
			preserveData: {},
		}),
	};
	const emitted: Array<{ type: string; taskIndex?: number }> = [];
	const tool = createSpawnAgentsTool({
		config: () => ({ ...baseConfig, tools: [] }),
		backend,
		agents: () => BUILTIN_AGENTS,
		emit: event => emitted.push(event as { type: string; taskIndex?: number }),
		concurrencyLimiter: createSubagentConcurrencyLimiter(2),
	});
	const updates: string[] = [];

	assert.equal(tool.name, "spawn_agents");
	const result = await tool.execute(
		{
			tasks: Array.from({ length: 5 }, (_, index) => ({
				task: `Task ${index}`,
			})),
		},
		{ onUpdate: update => updates.push(update) },
	);

	assert.equal(peak, 2);
	if (typeof result === "string") {
		assert.fail(`Expected a structured batch result, got: ${result}`);
	}
	assert.equal(result.details?.total, 5);
	assert.equal(result.details?.completed, 5);
	assert.match(result.content, /## Subagent 1: general \(completed\)/);
	assert.match(result.content, /## Subagent 5: general \(completed\)/);
	assert.equal(result.content.match(/\bdone\b/g)?.length, 5);
	// Per-task lifecycle is now structured (subagent_start/subagent_end with
	// taskIndex), not a `▶/↳/✓` marker-string stream on onUpdate.
	const starts = emitted.filter(event => event.type === "subagent_start");
	const ends = emitted.filter(event => event.type === "subagent_end");
	assert.equal(starts.length, 5);
	assert.equal(ends.length, 5);
	assert.deepEqual(
		new Set(starts.map(event => event.taskIndex)),
		new Set([0, 1, 2, 3, 4]),
	);
	assert.deepEqual(
		new Set(ends.map(event => event.taskIndex)),
		new Set([0, 1, 2, 3, 4]),
	);
	// Per-task text streaming is carried via subagent_event/childChunks (see
	// the taskIndex assertions above), not the top-level tool's onUpdate —
	// spawn_agents no longer forwards child text deltas there.
	assert.equal(updates.length, 0);
});

void test("spawn_agents requires more than one task", async () => {
	const tool = createSpawnAgentsTool({
		config: () => ({ ...baseConfig, tools: [] }),
		backend: new FakeBackend([]),
		agents: () => BUILTIN_AGENTS,
		emit: () => {},
	});

	assert.equal(
		await tool.execute({ tasks: [{ task: "Use spawn_agent instead" }] }, {}),
		"Error: spawn_agents requires at least two tasks.",
	);
});

void test("subagent concurrency limits are isolated between sessions", async () => {
	let active = 0;
	let peak = 0;
	const backend: LLMBackend = {
		model: "session-isolation",
		withModel() {
			return this;
		},
		async generate() {
			active++;
			peak = Math.max(peak, active);
			await new Promise<void>(resolve => setImmediate(resolve));
			active--;
			return { content: "done", toolCalls: [], stopReason: "stop" };
		},
		remote: async () => ({
			summary: "[remote compaction not configured]",
			preserveData: {},
		}),
	};
	const createSessionTool = () =>
		createSpawnAgentsTool({
			config: () => ({ ...baseConfig, tools: [] }),
			backend,
			agents: () => BUILTIN_AGENTS,
			emit: () => {},
			concurrencyLimiter: createSubagentConcurrencyLimiter(1),
		});
	const tasks = {
		tasks: [{ task: "First" }, { task: "Second" }],
	};

	await Promise.all([
		createSessionTool().execute(tasks, {}),
		createSessionTool().execute(tasks, {}),
	]);

	assert.equal(peak, 2);
});

void test("delegated metrics count executed and throwing tools without a configured budget", async () => {
	let executed = 0;
	const tools: Tool[] = ["constructor", "failing"].map(name => ({
		name,
		description: name,
		parameters: { type: "object", properties: {} },
		execute: async () => {
			executed++;
			if (name === "failing") throw new Error("Expected tool failure");
			return "ok";
		},
	}));
	const result = await runDelegatedAgent({
		task: "Run both probes",
		config: { ...baseConfig, runtimeHooksEnabled: false },
		tools,
		maxIterations: 3,
		onEvent: () => {},
		backend: new FakeBackend([
			{
				content: "",
				stopReason: "stop",
				toolCalls: tools.map((tool, index) => ({
					id: `call-${index}`,
					name: tool.name,
					arguments: "{}",
				})),
			},
			{ content: "Done", stopReason: "stop", toolCalls: [] },
		]),
	});
	assert.equal(executed, 2);
	assert.equal(result.toolCalls, executed);
	assert.deepEqual(result.toolCallsByName, { constructor: 1, failing: 1 });
});

void test("per-tool denial is excluded from execution counts and permits another tool", async () => {
	const executed: string[] = [];
	const tools: Tool[] = ["limited", "fallback"].map(name => ({
		name,
		description: name,
		parameters: { type: "object", properties: {} },
		execute: async () => {
			executed.push(name);
			return "ok";
		},
	}));
	const result = await runDelegatedAgent({
		task: "Respect tool-specific limits",
		config: {
			...baseConfig,
			runtimeHooksEnabled: false,
			toolExecution: "sequential",
		},
		tools,
		maxIterations: 3,
		budget: { toolLimits: { limited: 1 } },
		onEvent: () => {},
		backend: new FakeBackend([
			{
				content: "",
				stopReason: "stop",
				toolCalls: ["limited", "limited", "fallback"].map((name, index) => ({
					id: `call-${index}`,
					name,
					arguments: "{}",
				})),
			},
			{ content: "Done", stopReason: "stop", toolCalls: [] },
		]),
	});
	assert.deepEqual(executed, ["limited", "fallback"]);
	assert.equal(result.toolCalls, 2);
	assert.deepEqual(result.toolCallsByName, { limited: 1, fallback: 1 });
	assert.equal(result.status, "failed");
});
