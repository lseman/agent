import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bash } from "../../tools/bash.ts";
import { createManageTaskTool } from "../../tools/manage-task.ts";
import {
	BackgroundTaskRegistry,
	getBackgroundTaskRegistry,
} from "../../utilities/background-task-registry.ts";
import { DetachedProcessScope } from "../../utilities/process-scope.ts";
import { TerminalPool } from "../../utilities/terminal-pool.ts";
import { OutputAccumulator } from "../../utilities/truncate.ts";

test("background admission includes pending launches and rejects before starting bash", async () => {
	const scope = new DetachedProcessScope();
	const manager = scope.run(() => getBackgroundTaskRegistry());
	const reservations = Array.from({ length: 16 }, () => manager.reserveSlot());
	try {
		const result = await scope.run(() =>
			bash.execute(
				{ command: "printf should-not-run", waitMsBeforeAsync: 1 },
				{ cwd: process.cwd() },
			),
		);
		if (typeof result === "string") throw new Error("Expected result");
		expect(result.isError).toBe(true);
		expect(result.content).toContain("Background task limit");
		expect(manager.listTasks()).toHaveLength(0);
	} finally {
		for (const token of reservations) manager.releaseSlot(token);
		scope.close();
	}
});

test("completed history evicts old records while preserving their logs", async () => {
	const root = await mkdtemp(join(tmpdir(), "logician-task-retention-"));
	const manager = new BackgroundTaskRegistry(root, {
		maxRunning: 1,
		maxCompleted: 1,
	});
	const first = spawn(process.execPath, ["-e", "console.log('first')"], {
		stdio: ["pipe", "pipe", "pipe"],
	});
	const entry = manager.registerTask({
		command: "first",
		cwd: root,
		child: first,
	});
	expect(() => manager.reserveSlot()).toThrow("limit reached");
	await once(first, "close");
	await entry.closePromise;
	const second = spawn(process.execPath, ["-e", "console.log('second')"], {
		stdio: ["pipe", "pipe", "pipe"],
	});
	const next = manager.registerTask({
		command: "second",
		cwd: root,
		child: second,
	});
	try {
		await once(second, "close");
		await new Promise(resolve => setImmediate(resolve));
		expect(manager.listTasks().map(task => task.id)).toEqual([next.id]);
		expect(manager.getTask(entry.id)).toBeUndefined();
		expect(await readFile(entry.logFilePath, "utf8")).toContain("first");
	} finally {
		manager.cleanupAll();
		await rm(root, { recursive: true, force: true });
	}
});

test("a task retains its admission slot until output persistence settles", async () => {
	const root = await mkdtemp(join(tmpdir(), "logician-task-finalize-"));
	const manager = new BackgroundTaskRegistry(root, {
		maxRunning: 1,
		maxCompleted: 1,
	});
	let release: (() => void) | undefined;
	const gate = new Promise<void>(resolve => {
		release = resolve;
	});
	class SlowCapture extends OutputAccumulator {
		override async closeTempFile() {
			await gate;
		}
	}
	const child = spawn(process.execPath, ["-e", ""], {
		stdio: ["pipe", "pipe", "pipe"],
	});
	const entry = manager.registerTask({
		command: "fixture",
		cwd: root,
		child,
		output: new SlowCapture(),
	});
	await once(child, "close");
	try {
		expect(() => manager.reserveSlot()).toThrow("limit reached");
		release?.();
		await entry.closePromise;
		const token = manager.reserveSlot();
		manager.releaseSlot(token);
	} finally {
		release?.();
		await entry.closePromise;
		await rm(root, { recursive: true, force: true });
	}
});

test("manage_task resolves its registry in the active runtime", async () => {
	const first = new DetachedProcessScope();
	const second = new DetachedProcessScope();
	const tool = createManageTaskTool();
	const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
		stdio: ["pipe", "pipe", "pipe"],
	});
	const manager = first.run(() => getBackgroundTaskRegistry());
	const task = manager.registerTask({
		command: "private-first-runtime",
		cwd: process.cwd(),
		child,
	});
	try {
		expect(manager.sendInput(task.id, "x".repeat(1024 * 1024)).success).toBe(
			false,
		);
		const visible = await first.run(() => tool.execute({ action: "list" }, {}));
		const hidden = await second.run(() => tool.execute({ action: "list" }, {}));
		expect(typeof visible === "string" ? visible : visible.content).toContain(
			task.command,
		);
		expect(typeof hidden === "string" ? hidden : hidden.content).not.toContain(
			task.command,
		);
	} finally {
		manager.cleanupAll();
		await once(child, "close");
		first.close();
		second.close();
	}
});

test("persistent shell admission preserves existing sessions and releases closed slots", async () => {
	const pool = new TerminalPool(1);
	try {
		expect((await pool.execute("one", "printf first")).status).toBe(
			"completed",
		);
		const refused = await pool.execute("two", "printf forbidden");
		expect(refused.status).toBe("failed");
		expect(refused.content).toContain("terminal limit");
		expect(pool.getTerminal("two")).toBeUndefined();
		expect((await pool.execute("one", "printf retained")).content).toBe(
			"retained",
		);
		const child = pool.getTerminal("one")?.child;
		if (!child) throw new Error("Missing shell");
		pool.close("one");
		await once(child, "close");
		expect((await pool.execute("two", "printf admitted")).content).toBe(
			"admitted",
		);
	} finally {
		await pool.closeAll();
	}
});
