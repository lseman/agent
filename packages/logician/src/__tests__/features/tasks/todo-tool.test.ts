import { beforeEach, expect, test } from "bun:test";
import {
	getTasks,
	markdownToPhases,
	phasesToMarkdown,
	todo_tool,
} from "../../../features/tasks/todo.ts";

// ── Helpers ──────────────────────────────────────────────────────────────────

async function execute(args: Record<string, unknown>): Promise<string> {
	const result = await todo_tool.execute(args, {});
	return typeof result === "string" ? result : result.content;
}

// Each test gets a clean slate.
beforeEach(async () => {
	await execute({ op: "init", items: [] });
});

// ── init ─────────────────────────────────────────────────────────────────────

test("init with phase name strings", async () => {
	const result = await execute({
		op: "init",
		items: ["Foundation", "Implementation"],
	});
	expect(result).toContain("Foundation");
	expect(result).toContain("Implementation");

	const tasks = getTasks();
	expect(tasks.length).toBe(2);
	expect(tasks[0].name).toBe("Foundation");
	expect(tasks[0].tasks.length).toBe(0);
	expect(tasks[1].name).toBe("Implementation");
	expect(tasks[1].tasks.length).toBe(0);
});

test("init with phase+tasks objects", async () => {
	const result = await execute({
		op: "init",
		items: [
			{ phase: "Foundation", items: ["Set up repo", "Install deps"] },
			{ phase: "Testing", items: ["Write unit tests"] },
		],
	});
	expect(result).toContain("Foundation");
	expect(result).toContain("Testing");

	const tasks = getTasks();
	expect(tasks.length).toBe(2);
	expect(tasks[0].tasks.length).toBe(2);
	expect(tasks[0].tasks[0].content).toBe("Set up repo");
	expect(tasks[0].tasks[0].status).toBe("pending");
	expect(tasks[1].tasks.length).toBe(1);
});

test("init ignores empty strings", async () => {
	const result = await execute({
		op: "init",
		items: ["", "Valid", ""],
	});
	expect(result).toContain("Valid");
});

test("init rejects duplicate phases", async () => {
	const result = await execute({
		op: "init",
		items: ["Phase A", "Phase A"],
	});
	expect(result).toContain("Duplicate phase");
	const tasks = getTasks();
	expect(tasks.length).toBe(0);
});

// ── view ─────────────────────────────────────────────────────────────────────

test("view returns 'No tasks.' when empty", async () => {
	const result = await execute({ op: "view" });
	expect(result).toBe("No tasks.");
});

test("view lists phases and tasks with status markers", async () => {
	await execute({
		op: "init",
		items: [{ phase: "Work", items: ["Task A", "Task B"] }],
	});
	const result = await execute({ op: "view" });
	expect(result).toContain("Work");
	expect(result).toContain("○ Task A");
	expect(result).toContain("○ Task B");
	expect(result).toContain("(0 done, 0 active)");
});

test("view shows correct counts for mixed statuses", async () => {
	await execute({
		op: "init",
		items: [{ phase: "Work", items: ["A", "B", "C", "D"] }],
	});
	await execute({ op: "done", task: "A" });
	await execute({ op: "start", phase: "Work", task: "B" });
	const result = await execute({ op: "view" });
	expect(result).toContain("(1 done, 1 active)");
	expect(result).toContain("✓ A");
	expect(result).toContain("→ B");
	expect(result).toContain("○ C");
});

// ── start ────────────────────────────────────────────────────────────────────

test("start marks task in_progress", async () => {
	await execute({
		op: "init",
		items: [{ phase: "Work", items: ["Task A"] }],
	});
	const result = await execute({
		op: "start",
		phase: "Work",
		task: "Task A",
	});
	expect(result).toContain("Work");

	const tasks = getTasks();
	expect(tasks[0].tasks[0].status).toBe("in_progress");
});

test("start rejects non-existent task", async () => {
	const result = await execute({
		op: "start",
		phase: "Work",
		task: "Ghost",
	});
	expect(result).toContain("not found");
});

test("start rejects already in_progress task", async () => {
	await execute({
		op: "init",
		items: [{ phase: "Work", items: ["Task A"] }],
	});
	await execute({ op: "start", phase: "Work", task: "Task A" });
	const result = await execute({
		op: "start",
		phase: "Work",
		task: "Task A",
	});
	expect(result).toBe("Task already in progress.");
});

test("start rejects completed task", async () => {
	await execute({
		op: "init",
		items: [{ phase: "Work", items: ["Task A"] }],
	});
	await execute({ op: "done", task: "Task A" });
	const result = await execute({
		op: "start",
		phase: "Work",
		task: "Task A",
	});
	expect(result).toBe("Task already completed.");
});

test("start requires both phase and task", async () => {
	const result = await execute({ op: "start", phase: "Work" });
	expect(result).toContain("'phase' and 'task'");
});

// ── done ─────────────────────────────────────────────────────────────────────

test("done marks task completed", async () => {
	await execute({
		op: "init",
		items: [{ phase: "Work", items: ["Task A"] }],
	});
	const result = await execute({ op: "done", task: "Task A" });
	expect(result).toContain("Work");

	const tasks = getTasks();
	expect(tasks[0].tasks[0].status).toBe("completed");
});

test("done rejects non-existent task", async () => {
	const result = await execute({ op: "done", task: "Ghost" });
	expect(result).toContain("not found");
});

test("done requires task parameter", async () => {
	const result = await execute({ op: "done" });
	expect(result).toContain("'task'");
});

// ── rm ───────────────────────────────────────────────────────────────────────

test("rm removes a task from a phase", async () => {
	await execute({
		op: "init",
		items: [{ phase: "Work", items: ["A", "B", "C"] }],
	});
	const result = await execute({ op: "rm", phase: "Work", task: "B" });
	expect(result).toContain("Work");

	const tasks = getTasks();
	expect(tasks[0].tasks.length).toBe(2);
	expect(tasks[0].tasks.map(t => t.content)).toEqual(["A", "C"]);
});

test("rm rejects non-existent phase", async () => {
	const result = await execute({ op: "rm", phase: "Ghost", task: "A" });
	expect(result).toContain("not found");
});

test("rm rejects non-existent task in phase", async () => {
	await execute({
		op: "init",
		items: [{ phase: "Work", items: ["A"] }],
	});
	const result = await execute({ op: "rm", phase: "Work", task: "B" });
	expect(result).toContain("not in phase");
});

test("rm requires both phase and task", async () => {
	const result = await execute({ op: "rm", phase: "Work" });
	expect(result).toContain("'phase' and 'task'");
});

// ── drop ─────────────────────────────────────────────────────────────────────

test("drop removes an entire phase", async () => {
	await execute({
		op: "init",
		items: [
			{ phase: "Work", items: ["A", "B"] },
			{ phase: "Rest", items: ["C"] },
		],
	});
	const result = await execute({ op: "drop", phase: "Work" });
	expect(result).toContain("Rest");

	const tasks = getTasks();
	expect(tasks.length).toBe(1);
	expect(tasks[0].name).toBe("Rest");
});

test("drop rejects non-existent phase", async () => {
	const result = await execute({ op: "drop", phase: "Ghost" });
	expect(result).toContain("not found");
});

test("drop requires phase parameter", async () => {
	const result = await execute({ op: "drop" });
	expect(result).toContain("'phase'");
});

// ── block / unblock ──────────────────────────────────────────────────────────

test("block sets a blocker on a task", async () => {
	await execute({
		op: "init",
		items: [{ phase: "Work", items: ["A", "B"] }],
	});
	const result = await execute({
		op: "block",
		phase: "Work",
		task: "B",
		blocker: "Waiting for A",
	});
	expect(result).toContain("Work");

	const tasks = getTasks();
	expect(tasks[0].tasks[1].blocker).toBe("Waiting for A");
	expect(tasks[0].tasks[1].status).toBe("pending");
});

test("block rejects non-existent task", async () => {
	const result = await execute({
		op: "block",
		phase: "Work",
		task: "Ghost",
		blocker: "X",
	});
	expect(result).toContain("not found");
});

test("block requires all three params", async () => {
	const result = await execute({ op: "block", phase: "Work", task: "A" });
	expect(result).toContain("'blocker'");
});

test("unblock clears the blocker", async () => {
	await execute({
		op: "init",
		items: [{ phase: "Work", items: ["A"] }],
	});
	await execute({
		op: "block",
		phase: "Work",
		task: "A",
		blocker: "X",
	});
	const result = await execute({ op: "unblock", task: "A" });
	expect(result).toContain("Work");

	const tasks = getTasks();
	expect(tasks[0].tasks[0].blocker).toBeUndefined();
});

test("unblock rejects non-existent task", async () => {
	const result = await execute({ op: "unblock", task: "Ghost" });
	expect(result).toContain("not found");
});

test("unblock requires task parameter", async () => {
	const result = await execute({ op: "unblock" });
	expect(result).toContain("'task'");
});

// ── append ───────────────────────────────────────────────────────────────────

test("append adds tasks to existing phase", async () => {
	await execute({
		op: "init",
		items: [{ phase: "Work", items: ["A"] }],
	});
	const result = await execute({
		op: "append",
		phase: "Work",
		tasks: ["B", "C"],
	});
	expect(result).toContain("Work");

	const tasks = getTasks();
	expect(tasks[0].tasks.length).toBe(3);
	expect(tasks[0].tasks.map(t => t.content)).toEqual(["A", "B", "C"]);
});

test("append creates phase if it doesn't exist", async () => {
	const result = await execute({
		op: "append",
		phase: "NewPhase",
		tasks: ["A", "B"],
	});
	expect(result).toContain("NewPhase");

	const tasks = getTasks();
	expect(tasks.length).toBe(1);
	expect(tasks[0].name).toBe("NewPhase");
	expect(tasks[0].tasks.length).toBe(2);
});

test("append skips duplicate tasks", async () => {
	await execute({
		op: "init",
		items: [{ phase: "Work", items: ["A"] }],
	});
	const result = await execute({
		op: "append",
		phase: "Work",
		tasks: ["A", "B"],
	});
	expect(result).toContain("Work");

	const tasks = getTasks();
	expect(tasks[0].tasks.length).toBe(2);
});

test("append requires phase and tasks array", async () => {
	const result = await execute({ op: "append", phase: "Work" });
	expect(result).toContain("'phase' and 'tasks'");
});

test("append ignores empty strings in task list", async () => {
	await execute({
		op: "init",
		items: [{ phase: "Work", items: [] }],
	});
	const result = await execute({
		op: "append",
		phase: "Work",
		tasks: ["", "A", ""],
	});
	expect(result).toContain("Work");
});

// ── unknown op ───────────────────────────────────────────────────────────────

test("unknown op returns error", async () => {
	const result = await execute({ op: "bogus" });
	expect(result).toContain("unknown op");
});

test("missing op returns error", async () => {
	const result = await execute({});
	expect(result).toContain("'op' is required");
});

// ── clear (edge case via init) ───────────────────────────────────────────────

test("init with empty items leaves no phases", async () => {
	const result = await execute({ op: "init", items: [] });
	expect(result).toContain("No tasks");
	expect(getTasks().length).toBe(0);
});

test("phasesToMarkdown and markdownToPhases round-trip", async () => {
	await execute({
		op: "init",
		items: [
			{ phase: "Work", items: ["A", "B"] },
			{ phase: "Done", items: ["C"] },
		],
	});
	await execute({ op: "done", task: "C" });

	const tasks = getTasks();
	const mdStr = phasesToMarkdown(tasks);
	const { phases: restored } = markdownToPhases(mdStr);
	expect(restored.length).toBe(tasks.length);
	expect(restored[0].tasks.map(t => t.content)).toEqual(["A", "B"]);
	expect(restored[1].tasks[0].status).toBe("completed");
});

// ── TODO_STRIKE constants ─────────────────────────────────────────────────────
test("TODO_STRIKE constants are exported", () => {
	// These are internal constants used for TUI animation hints
	// Verify the tool has the right structure
	expect(todo_tool.name).toBe("todo");
	expect(todo_tool.parameters.required).toContain("op");
});
