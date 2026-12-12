import { expect, test } from "bun:test";
import {
	type TaskMutationContext,
	TaskStore,
} from "../../../features/tasks/state.ts";
import {
	createTaskLedger,
	createTodoTool,
} from "../../../features/tasks/todo.ts";

test("async task observer failure preserves commits, later observers, and diagnostics", async () => {
	const store = new TaskStore();
	const failure = new Error("expected task observer failure");
	const diagnostics: unknown[][] = [];
	const original = console.error;
	console.error = (...args) => {
		diagnostics.push(args);
	};
	let healthy = 0;
	try {
		store.onTodosChanged(async () => {
			await Promise.resolve();
			throw failure;
		});
		store.onTodosChanged(() => {
			healthy++;
		});
		await createTodoTool(store).execute(
			{ op: "init", items: [{ phase: "Work", items: ["One"] }] },
			{},
		);
		await Bun.sleep(0);
		expect(healthy).toBe(1);
		expect(store.getTasks()[0]?.tasks[0]?.content).toBe("One");
		expect(diagnostics).toEqual([["[todo] change listener failed:", failure]]);
	} finally {
		console.error = original;
	}
});

test("task stores own tool mutations and live ledgers independently", async () => {
	const first = new TaskStore();
	const second = new TaskStore();
	const ledger = createTaskLedger(first);
	expect(ledger.snapshot()).toEqual([]);
	await createTodoTool(first).execute(
		{ op: "init", items: [{ phase: "A", items: ["One"] }] },
		{},
	);
	expect(ledger.snapshot()).toEqual([
		{ id: 0, subject: "A: One", status: "pending" },
	]);
	expect(second.getTasks()).toEqual([]);
	await createTodoTool(second).execute(
		{ op: "init", items: [{ phase: "B", items: ["Two"] }] },
		{},
	);
	first.clear();
	expect(ledger.snapshot()).toEqual([]);
	expect(second.getTasks()[0]?.name).toBe("B");
});

test("snapshots, drafts, observers, and transition reads cannot mutate stored tasks", () => {
	const store = new TaskStore();
	let retained: TaskMutationContext | undefined;
	store.mutateTasks(ctx => {
		retained = ctx;
		ctx.phases.push({
			name: "Work",
			tasks: [{ content: "Task", status: "pending", notes: ["original"] }],
		});
		return { value: undefined, changed: true };
	});
	retained?.phases[0].tasks[0].notes?.push("retained");
	store.getTasks()[0].tasks[0].notes?.push("read");
	store.mutateTasks(ctx => {
		ctx.phases[0].tasks[0].notes?.push("discarded");
		return { value: undefined, changed: false };
	});
	store.onTodosChanged((phases, transitions) => {
		phases[0].tasks[0].notes?.push("observer");
		if (transitions[0]) transitions[0].content = "changed";
	});
	const observed: unknown[] = [];
	store.onTodosChanged((phases, transitions) => {
		observed.push(phases[0].tasks[0].notes, transitions);
	});
	store.mutateTasks(ctx => {
		ctx.phases[0].tasks[0].status = "completed";
		return { value: undefined, changed: true };
	});
	store.getCompletedTransitions()[0].content = "read mutation";
	expect(store.getTasks()[0].tasks[0].notes).toEqual(["original"]);
	expect(store.getCompletedTransitions()).toEqual([
		{ phase: "Work", content: "Task" },
	]);
	expect(observed).toEqual([
		["original"],
		[{ phase: "Work", content: "Task" }],
	]);
});

test("task operations honor phase selection and reject ambiguous labels atomically", async () => {
	const store = new TaskStore();
	const tool = createTodoTool(store);
	await tool.execute(
		{
			op: "init",
			items: [
				{ phase: "A", items: ["Repeat"] },
				{ phase: "B", items: ["Repeat"] },
			],
		},
		{},
	);
	let changes = 0;
	store.onTodosChanged(() => {
		changes++;
	});
	const initial = store.getTasks();
	expect(await tool.execute({ op: "done", task: "Repeat" }, {})).toEqual(
		expect.objectContaining({
			isError: true,
			content: expect.stringContaining("ambiguous"),
		}),
	);
	expect(
		await tool.execute({ op: "start", phase: "Missing", task: "Repeat" }, {}),
	).toEqual(
		expect.objectContaining({
			isError: true,
			content: expect.stringContaining("not found"),
		}),
	);
	expect(store.getTasks()).toEqual(initial);
	expect(changes).toBe(0);
	await tool.execute({ action: "start", phase: "B", task: "Repeat" }, {});
	expect(store.getTasks().map(phase => phase.tasks[0].status)).toEqual([
		"pending",
		"in_progress",
	]);
	await tool.execute({ op: "done", phase: "B", task: "Repeat" }, {});
	expect(store.getCompletedTransitions()).toEqual([
		{ phase: "B", content: "Repeat" },
	]);
	await tool.execute(
		{ op: "block", phase: "B", task: "Repeat", blocker: "waiting" },
		{},
	);
	expect(store.getTasks().map(phase => phase.tasks[0].blocker)).toEqual([
		undefined,
		"waiting",
	]);
	await tool.execute({ op: "unblock", phase: "B", task: "Repeat" }, {});
	expect(store.getTasks().map(phase => phase.tasks[0].blocker)).toEqual([
		undefined,
		undefined,
	]);
	expect(store.getTasks()[0]).toEqual(initial[0]);
});

test("todo validation failures are structured errors and do not change state", async () => {
	const store = new TaskStore();
	const tool = createTodoTool(store);
	await tool.execute(
		{ op: "init", items: [{ phase: "Work", items: ["Task"] }] },
		{},
	);
	const before = store.getTasks();
	for (const args of [
		{},
		{ op: "unknown" },
		{ op: "done", task: "missing" },
		{
			op: "init",
			items: [
				{ phase: "duplicate", items: [] },
				{ phase: "duplicate", items: [] },
			],
		},
		tool.prepareArguments?.("null") ?? {},
		tool.prepareArguments?.("[]") ?? {},
	]) {
		const result = await tool.execute(args, {});
		expect(result).toEqual(
			expect.objectContaining({ isError: true, content: expect.any(String) }),
		);
		expect(store.getTasks()).toEqual(before);
	}
});

test("todo annotations target one phase, preserve status, and appear in views", async () => {
	const store = new TaskStore();
	const tool = createTodoTool(store);
	await tool.execute(
		{
			op: "init",
			items: [
				{ phase: "A", items: ["Task"] },
				{ phase: "B", items: ["Task"] },
			],
		},
		{},
	);
	await tool.execute(
		{
			op: "start",
			phase: "B",
			task: "Task",
			details: "Parser\ncontext",
			note: "First\ncheck",
		},
		{},
	);
	await tool.execute(
		{ op: "update", phase: "B", task: "Task", note: "Second check" },
		{},
	);
	const tasks = store.getTasks();
	expect(tasks[0].tasks[0]).toEqual({ content: "Task", status: "pending" });
	expect(tasks[1].tasks[0]).toEqual({
		content: "Task",
		status: "in_progress",
		details: "Parser context",
		notes: ["First check", "Second check"],
	});
	const viewResult = await tool.execute({ op: "view" }, {});
	expect(viewResult).toEqual(expect.objectContaining({ isError: false }));
	const view = typeof viewResult === "string" ? viewResult : viewResult.content;
	expect(view).toContain("Parser context");
	expect(view).toContain("First check");
	expect(view).toContain("Second check");
	await tool.execute(
		{ op: "update", phase: "B", task: "Task", details: "" },
		{},
	);
	expect(store.getTasks()[1].tasks[0].details).toBeUndefined();
	expect(store.getTasks()[1].tasks[0].status).toBe("in_progress");
});

test("invalid todo metadata rejects status and context changes atomically", async () => {
	const store = new TaskStore();
	const tool = createTodoTool(store);
	await tool.execute(
		{ op: "init", items: [{ phase: "Work", items: ["Task"] }] },
		{},
	);
	const before = store.getTasks();
	let notifications = 0;
	store.onTodosChanged(() => {
		notifications++;
	});
	for (const args of [
		{ op: "done", task: "Task", note: " " },
		{ op: "done", task: "Task", details: 42 },
		{ op: "update", task: "Task", details: "x".repeat(4001) },
		{ op: "update", task: "Task" },
		{ op: "view", note: "ignored" },
		{ op: "init", items: [], details: "ignored" },
	]) {
		expect(await tool.execute(args, {})).toEqual(
			expect.objectContaining({ isError: true }),
		);
		expect(store.getTasks()).toEqual(before);
	}
	expect(notifications).toBe(0);
	store.mutateTasks(ctx => {
		ctx.phases[0].tasks[0].notes = Array.from({ length: 100 }, () => "check");
		return { value: undefined, changed: true };
	});
	expect(
		await tool.execute(
			{
				op: "done",
				task: "Task",
				note: "one more",
				details: "must not persist",
			},
			{},
		),
	).toEqual(expect.objectContaining({ isError: true }));
	expect(store.getTasks()[0].tasks[0].status).toBe("pending");
	expect(store.getTasks()[0].tasks[0].details).toBeUndefined();
	expect(store.getTasks()[0].tasks[0].notes).toHaveLength(100);
});
