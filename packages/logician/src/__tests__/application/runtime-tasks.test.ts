import { expect, test } from "bun:test";
import { RuntimeTasks } from "../../application/tasks/runtime-tasks.ts";
import { TodoTracker } from "../../application/tasks/todo-tracker.ts";
import { AgentSession } from "../../engine/agent/agent-session.ts";
import type { RuntimeEvent } from "../../engine/contracts/events.ts";
import type { LLMBackend } from "../../engine/index.ts";
import { createTodoTool } from "../../features/tasks/todo.ts";

function host(steer: (text: string) => void) {
	return {
		getActiveToolNames: () => ["todo", "write"],
		getMutatingToolNames: () => ["write"],
		getCurrentPromptText: () => "implement the feature",
		isFirstTurn: () => true,
		isPlanMode: () => false,
		modelSupportsToolChoice: () => true,
		steer,
	};
}

const turn = { messages: [], iteration: 1, hadToolCalls: false };
const init = { op: "init", items: [{ phase: "Work", items: ["Task"] }] };

test("runtime tasks isolate policy from progress observers and reset reminder budgets with the conversation", async () => {
	const steered: string[] = [];
	const tasks = new RuntimeTasks(
		host(text => {
			steered.push(text);
		}),
		event => {
			if (event.type === "todos")
				for (const phase of event.phases)
					for (const task of phase.tasks) task.status = "completed";
		},
	);
	const tool = createTodoTool(tasks.store);
	const hooks = tasks.createHooks(undefined);
	await tool.execute(init, {});
	expect(tasks.ledger.snapshot()[0]?.status).toBe("pending");
	for (let index = 0; index < 4; index++)
		await hooks?.shouldStopAfterTurn?.(turn);
	expect(steered).toHaveLength(1);
	tasks.clear();
	expect(tasks.ledger.snapshot()).toEqual([]);
	await tool.execute(init, {});
	await hooks?.shouldStopAfterTurn?.(turn);
	expect(steered).toHaveLength(2);
	tasks.close();
});

test("runtime tasks own live ledger, completion events, and observer detachment", async () => {
	const events: RuntimeEvent[] = [];
	const tasks = new RuntimeTasks(
		host(() => {}),
		event => {
			events.push(event);
		},
	);
	const tool = createTodoTool(tasks.store);
	expect(tasks.ledger.snapshot()).toEqual([]);
	await tool.execute(init, {});
	await tool.execute({ op: "done", task: "Task" }, {});
	const event = events.at(-1);
	expect(event?.type === "todos" ? event.completedTasks : undefined).toEqual([
		{ phase: "Work", content: "Task" },
	]);
	expect(tasks.ledger.snapshot()[0]?.status).toBe("completed");
	tasks.clear();
	expect(tasks.ledger.snapshot()).toEqual([]);
	tasks.close();
	tasks.close();
	const count = events.length;
	await tool.execute(init, {});
	expect(events).toHaveLength(count);
	expect(tasks.ledger.snapshot()[0]?.status).toBe("pending");
});

test("todo policy task snapshots do not share objects with callers", () => {
	const tracker = new TodoTracker(host(() => {}));
	const phases = [
		{ name: "Work", tasks: [{ content: "Task", status: "pending" as const }] },
	];
	tracker.setPhases(phases);
	phases[0].tasks[0].content = "caller changed";
	tracker.getPhases()[0].tasks[0].content = "reader changed";
	expect(tracker.getPhases()[0].tasks[0].content).toBe("Task");
	expect(tracker.checkCompletion()).toBe(true);
});

test("task reminder budgets follow prompts and material task progress", async () => {
	const steered: string[] = [];
	const tasks = new RuntimeTasks(
		host(text => {
			steered.push(text);
		}),
		() => {},
	);
	const tool = createTodoTool(tasks.store);
	const hooks = tasks.createHooks(undefined);
	await tool.execute(
		{ op: "init", items: [{ phase: "Work", items: ["A", "B"] }] },
		{},
	);
	const start = {
		prompt: "implement the feature",
		messages: [],
		systemPrompt: "",
	};
	await hooks?.beforeAgentStart?.(start);
	await hooks?.shouldStopAfterTurn?.(turn);
	await hooks?.shouldStopAfterTurn?.(turn);
	expect(steered).toHaveLength(1);
	await tool.execute({ op: "update", task: "A", note: "annotation only" }, {});
	await hooks?.shouldStopAfterTurn?.(turn);
	expect(steered).toHaveLength(1);
	await tool.execute({ op: "done", task: "A" }, {});
	await hooks?.shouldStopAfterTurn?.(turn);
	expect(steered).toHaveLength(2);
	await tool.execute({ op: "start", phase: "Work", task: "B" }, {});
	await hooks?.shouldStopAfterTurn?.(turn);
	expect(steered).toHaveLength(3);
	await tool.execute(
		{ op: "block", phase: "Work", task: "B", blocker: "dependency" },
		{},
	);
	await hooks?.shouldStopAfterTurn?.(turn);
	expect(steered).toHaveLength(3);
	await hooks?.beforeAgentStart?.({ ...start, prompt: "continue the feature" });
	await hooks?.shouldStopAfterTurn?.(turn);
	expect(steered).toHaveLength(4);
	tasks.close();
});

test("task mid-run reminders reach the next provider request in the same prompt", async () => {
	let session: AgentSession;
	const tasks = new RuntimeTasks(
		host(text => session.steerQueue(text)),
		() => {},
	);
	const todo = createTodoTool(tasks.store);
	await todo.execute(init, {});
	let calls = 0;
	const backend: LLMBackend = {
		model: "test",
		withModel: () => backend,
		remote: async () => ({ summary: "unused", preserveData: {} }),
		generate: async messages => {
			calls++;
			if (calls === 13) {
				expect(JSON.stringify(messages)).toContain("todo item");
				expect(JSON.stringify(messages)).toContain("still open");
			}
			if (calls <= 13)
				return {
					content: "",
					toolCalls: [
						{
							id: String(calls),
							name: calls === 13 ? "todo" : "write",
							arguments:
								calls === 13
									? JSON.stringify({ op: "done", task: "Task" })
									: "{}",
						},
					],
					stopReason: "stop",
				};
			return { content: "done", toolCalls: [], stopReason: "stop" };
		},
	};
	session = new AgentSession({
		backend,
		maxIterations: 15,
		config: {
			baseUrl: "http://fake",
			model: "test",
			executionProfile: "minimal",
			runtimeHooksEnabled: false,
			proactiveCompactionEnabled: false,
			hooks: tasks.createHooks(undefined),
			tools: [
				todo,
				{
					name: "write",
					description: "record a mutation",
					parameters: { type: "object", properties: {} },
					execute: async () => "applied",
				},
			],
		},
	});
	try {
		await session.prompt("implement the feature");
		expect(calls).toBe(14);
		expect(tasks.ledger.snapshot()[0]?.status).toBe("completed");
	} finally {
		tasks.close();
	}
});
