import { test } from "bun:test";
import assert from "node:assert/strict";
import { createTodoHooks } from "../../application/tasks/todo-hooks.ts";
import { TodoTracker } from "../../application/tasks/todo-tracker.ts";
import { AgentSession } from "../../engine/agent/agent-session.ts";
import type { LLMBackend } from "../../engine/index.ts";
import { TaskStore } from "../../features/tasks/state.ts";
import { createTodoTool } from "../../features/tasks/todo.ts";

function tracker(steer: (text: string) => void = () => {}) {
	return new TodoTracker({
		getActiveToolNames: () => ["todo", "write", "read"],
		getMutatingToolNames: () => ["write"],
		getCurrentPromptText: () => "implement the feature",
		isFirstTurn: () => true,
		isPlanMode: () => false,
		modelSupportsToolChoice: () => true,
		steer,
	});
}

test("todo hooks preserve host startup messages, prompt override, diagnostics and stop decisions", async () => {
	const owner = tracker();
	let diagnosed = false;
	const hooks = createTodoHooks(owner, () => {}, {
		beforeAgentStart: async () => ({
			systemPrompt: "host policy",
			messages: [{ role: "user", content: "host context" }],
		}),
		afterToolCall: async () => {
			diagnosed = true;
			return { content: "diagnostic failure", isError: true };
		},
		shouldStopAfterTurn: async () => true,
	});
	const before = await hooks?.beforeAgentStart?.({
		prompt: "implement",
		systemPrompt: "original",
		messages: [],
	});
	assert.equal(before?.systemPrompt, "host policy");
	assert.ok(
		before?.messages?.some(
			message => "content" in message && message.content === "host context",
		),
	);
	assert.ok(
		before?.messages?.some(
			message =>
				"content" in message && String(message.content).includes("MUST call"),
		),
	);
	const after = await hooks?.afterToolCall?.({
		toolCall: { id: "write", name: "write", arguments: "{}" },
		args: {},
		result: "written",
		isError: false,
		iteration: 1,
	});
	assert.equal(diagnosed, true);
	assert.deepEqual(after, { content: "diagnostic failure", isError: true });
	assert.equal(
		await hooks?.shouldStopAfterTurn?.({
			messages: [],
			iteration: 1,
			hadToolCalls: false,
		}),
		true,
	);
});

test("read-only results do not count toward todo mutation nudges", async () => {
	const owner = tracker();
	owner.setPhases([
		{ name: "work", tasks: [{ content: "implement", status: "pending" }] },
	]);
	const hooks = createTodoHooks(owner, () => {}, undefined);
	for (let index = 0; index < 12; index++)
		await hooks?.afterToolCall?.({
			toolCall: { id: String(index), name: "read", arguments: "{}" },
			args: {},
			result: "read",
			isError: false,
			iteration: 1,
		});
	assert.equal(owner.createMidRunNudge(), undefined);
	for (let index = 0; index < 12; index++) owner.onMutatingToolResult("write");
	assert.ok(owner.createMidRunNudge());
});

test("todo completion reminders continue within the same harness run", async () => {
	let session: AgentSession;
	const owner = tracker(text => session.steerQueue(text));
	let calls = 0;
	const backend: LLMBackend = {
		model: "todo-test",
		withModel: () => backend,
		remote: async () => ({ summary: "unused", preserveData: {} }),
		generate: async messages => {
			calls++;
			if (calls === 3)
				assert.match(
					JSON.stringify(messages.at(-1)),
					/still|unfinished|incomplete|remain/i,
				);
			return calls === 1 || calls === 3
				? {
						content: "",
						toolCalls: [
							{
								id: `todo-${calls}`,
								name: "todo",
								arguments: JSON.stringify({ completed: calls === 3 }),
							},
						],
						stopReason: "stop",
					}
				: { content: "Finished", toolCalls: [], stopReason: "stop" };
		},
	};
	session = new AgentSession({
		backend,
		maxIterations: 6,
		config: {
			baseUrl: "http://fake",
			model: "todo-test",
			executionProfile: "minimal",
			proactiveCompactionEnabled: false,
			runtimeHooksEnabled: false,
			hooks: createTodoHooks(owner, () => {}, undefined),
			tools: [
				{
					name: "todo",
					description: "Update tasks",
					parameters: {
						type: "object",
						properties: { completed: { type: "boolean" } },
					},
					execute: async args =>
						JSON.stringify({
							value: {
								phases: [
									{
										name: "work",
										tasks: [
											{
												content: "implement",
												status: args.completed ? "completed" : "pending",
											},
										],
									},
								],
							},
						}),
				},
			],
		},
	});
	await session.prompt("implement the feature");
	assert.equal(calls, 4);
	assert.equal(owner.getPhases()[0]?.tasks[0]?.status, "completed");
	assert.equal(session.phase, "idle");
});

test("todo eagerness uses the current request instead of a stale host prompt", async () => {
	const hooks = createTodoHooks(tracker(), () => {}, undefined);
	const result = await hooks?.beforeAgentStart?.({
		prompt: "How does this work?",
		systemPrompt: "policy",
		messages: [],
	});
	assert.equal(result, undefined);
	const choice = await hooks?.getToolChoice?.({
		messages: [{ role: "user", content: "How does this work?" }],
		iteration: 1,
		availableTools: ["todo"],
	});
	assert.equal(choice, undefined);
});

test("disabled todo configuration removes the tool from the default execution targets", async () => {
	const { createDefaultTools } = await import("../../tools/default-tools.ts");
	assert.equal(
		createDefaultTools({ todoEnabled: false }).some(
			tool => tool.name === "todo",
		),
		false,
	);
	assert.equal(
		createDefaultTools({ todoEnabled: true }).some(
			tool => tool.name === "todo",
		),
		true,
	);
});

test("rejected todo operations reach the harness as failures and preserve mutation reminders", async () => {
	const store = new TaskStore();
	const tool = createTodoTool(store);
	await tool.execute(
		{ op: "init", items: [{ phase: "work", items: ["implement"] }] },
		{},
	);
	const owner = tracker();
	owner.setPhases([
		{ name: "work", tasks: [{ content: "implement", status: "pending" }] },
	]);
	const errors: Array<boolean | undefined> = [];
	const backend: LLMBackend = {
		model: "test",
		withModel: () => backend,
		remote: async () => ({ summary: "unused", preserveData: {} }),
		generate: async () => {
			for (let index = 0; index < 12; index++)
				owner.onMutatingToolResult("write");
			return {
				content: "",
				toolCalls: [
					{
						id: "invalid",
						name: "todo",
						arguments: JSON.stringify({ op: "done", task: "missing" }),
					},
				],
				stopReason: "stop",
			};
		},
	};
	const session = new AgentSession({
		backend,
		maxIterations: 1,
		config: {
			baseUrl: "http://fake",
			model: "test",
			executionProfile: "minimal",
			runtimeHooksEnabled: false,
			proactiveCompactionEnabled: false,
			tools: [tool],
			hooks: createTodoHooks(owner, () => {}, undefined),
		},
	});
	session.observe({
		event: event => {
			if (event.type === "tool_execution_end") errors.push(event.isError);
		},
	});
	await session.prompt("implement the feature");
	assert.deepEqual(errors, [true]);
	assert.equal(store.getTasks()[0].tasks[0].status, "pending");
	assert.ok(
		owner.createMidRunNudge(),
		"failed todo must not reset mutation progress budget",
	);
});

test("successful todo views do not trigger Auto recovery from task failure vocabulary", async () => {
	const store = new TaskStore();
	const tool = createTodoTool(store);
	await tool.execute(
		{
			op: "init",
			items: [{ phase: "Error handling", items: ["Investigate failed tests"] }],
		},
		{},
	);
	await tool.execute(
		{
			op: "done",
			task: "Investigate failed tests",
			note: "Reviewed failure cases",
		},
		{},
	);
	const owner = tracker();
	owner.setPhases([
		{
			name: "Error handling",
			tasks: [{ content: "Investigate failed tests", status: "completed" }],
		},
	]);
	let calls = 0;
	const modes: string[] = [];
	const backend: LLMBackend = {
		model: "test",
		withModel: () => backend,
		remote: async () => ({ summary: "unused", preserveData: {} }),
		generate: async () =>
			++calls < 3
				? {
						content: "",
						toolCalls: [
							{
								id: String(calls),
								name: "todo",
								arguments: JSON.stringify({ op: "view" }),
							},
						],
						stopReason: "stop",
					}
				: { content: "done", toolCalls: [], stopReason: "stop" },
	};
	const session = new AgentSession({
		backend,
		maxIterations: 3,
		config: {
			baseUrl: "http://fake",
			model: "test",
			inferenceMode: "auto",
			executionProfile: "minimal",
			runtimeHooksEnabled: false,
			proactiveCompactionEnabled: false,
			tools: [tool],
			hooks: createTodoHooks(owner, () => {}, undefined),
		},
	});
	session.observe({
		event: event => {
			if (event.type === "inference_mode_selected" && event.effectiveMode)
				modes.push(event.effectiveMode);
		},
	});
	await session.prompt("inspect task progress");
	assert.equal(calls, 3);
	assert.deepEqual(
		session.messages
			.filter(message => message.role === "tool")
			.map(message => message.isError),
		[false, false],
	);
	assert.ok(modes.includes("instruct-coding"));
	assert.equal(modes.includes("thinking-coding"), false);
});

for (const kind of ["stop", "tool"] as const) {
	test(`cancelled ${kind} host callbacks cannot dispatch late todo policy actions`, async () => {
		const steered: string[] = [];
		const owner = tracker(text => {
			steered.push(text);
		});
		owner.setPhases([
			{ name: "Work", tasks: [{ content: "Task", status: "pending" }] },
		]);
		for (let index = 0; index < 12; index++)
			owner.onMutatingToolResult("write");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const wait = async () => {
			entered.resolve();
			await release.promise;
			return undefined;
		};
		const hooks = createTodoHooks(
			owner,
			() => {},
			kind === "stop" ? { shouldStopAfterTurn: wait } : { afterToolCall: wait },
		);
		const parent = new AbortController();
		const pending =
			kind === "stop"
				? hooks?.shouldStopAfterTurn?.(
						{ messages: [], iteration: 1, hadToolCalls: false },
						parent.signal,
					)
				: hooks?.afterToolCall?.(
						{
							toolCall: { id: "write", name: "write", arguments: "{}" },
							args: {},
							result: "applied",
							isError: false,
							iteration: 1,
						},
						parent.signal,
					);
		await entered.promise;
		parent.abort();
		release.resolve();
		await pending;
		assert.deepEqual(steered, []);
		if (kind === "tool") assert.ok(owner.createMidRunNudge());
	});
}

test("mid-run nudges require fresh mutation progress and reset with each prompt", async () => {
	const steered: string[] = [];
	const owner = tracker(text => {
		steered.push(text);
	});
	owner.setPhases([
		{ name: "Work", tasks: [{ content: "Task", status: "pending" }] },
	]);
	const hooks = createTodoHooks(owner, () => {}, undefined);
	const start = {
		prompt: "implement the feature",
		messages: [],
		systemPrompt: "",
	};
	await hooks?.beforeAgentStart?.(start);
	for (let index = 1; index <= 30; index++) {
		await hooks?.afterToolCall?.({
			toolCall: { id: String(index), name: "write", arguments: "{}" },
			args: {},
			result: "applied",
			isError: false,
			iteration: index,
		});
		if (index === 12 || index === 13) assert.equal(steered.length, 1);
	}
	assert.equal(steered.length, 2);
	await hooks?.beforeAgentStart?.(start);
	for (let index = 0; index < 12; index++)
		await hooks?.afterToolCall?.({
			toolCall: { id: String(index), name: "write", arguments: "{}" },
			args: {},
			result: "applied",
			isError: false,
			iteration: index,
		});
	assert.equal(steered.length, 3);
});
