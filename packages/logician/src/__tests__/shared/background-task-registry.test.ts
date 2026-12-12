import { test } from "bun:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundTaskRegistry } from "../../utilities/background-task-registry.ts";
import { getShellConfig } from "../../utilities/shell.ts";

void test("background status bounds newline-free output without reloading the log", async () => {
	const logDir = mkdtempSync(join(tmpdir(), "logician-task-bounds-"));
	const manager = new BackgroundTaskRegistry(logDir);
	const child = spawn(
		process.execPath,
		["-e", "process.stdout.write('x'.repeat(4194304) + 'TAIL')"],
		{
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	const entry = manager.registerTask({
		command: "fixture",
		cwd: logDir,
		child,
	});
	await new Promise<void>(resolve => child.once("close", () => resolve()));
	await entry.output.closeTempFile();
	try {
		// Status uses stream accounting and a bounded preview, even when the
		// on-disk log changes independently or grows arbitrarily large.
		writeFileSync(entry.logFilePath, "unrelated".repeat(200000));
		const status = manager.getTaskStatus(entry.id, Number.POSITIVE_INFINITY);
		assert.ok(status);
		assert.equal(status.totalBytes, 4194308);
		assert.equal(status.outputError, undefined);
		assert.equal(status.status, "completed");
		assert.equal(status.totalLines, 1);
		assert.equal(status.truncated, true);
		assert.ok(Buffer.byteLength(status.recentOutput) <= 50 * 1024);
		assert.ok(status.recentOutput.endsWith("TAIL"));
	} finally {
		const capture = entry.output.snapshot().fullOutputPath;
		if (capture) rmSync(capture, { force: true });
		rmSync(logDir, { recursive: true, force: true });
	}
});

void test("BackgroundTaskRegistry registers, tracks, lists and gets status of a background task", async () => {
	const logDir = mkdtempSync(join(tmpdir(), "logician-task-mgr-"));
	const manager = new BackgroundTaskRegistry(logDir);
	const { shell, args } = getShellConfig();

	const child = spawn(
		shell,
		[...args, "echo 'hello task'; sleep 0.2; echo 'done task'"],
		{
			stdio: ["pipe", "pipe", "pipe"],
		},
	);

	const entry = manager.registerTask({
		command: "echo 'hello task'; sleep 0.2; echo 'done task'",
		cwd: logDir,
		child,
	});

	assert.ok(entry.id.startsWith("task-"));
	assert.equal(entry.status, "running");

	const list = manager.listTasks();
	assert.equal(list.length, 1);
	assert.equal(list[0].id, entry.id);

	// Wait for process to complete
	await new Promise(r => setTimeout(r, 400));

	const status = manager.getTaskStatus(entry.id);
	assert.ok(status !== null);
	assert.equal(status?.status, "completed");
	assert.equal(status?.exitCode, 0);
	assert.match(status?.recentOutput ?? "", /hello task/);
	assert.match(status?.recentOutput ?? "", /done task/);

	manager.cleanupAll();
});

void test("BackgroundTaskRegistry allows sending stdin and killing a task", async () => {
	const logDir = mkdtempSync(join(tmpdir(), "logician-task-kill-"));
	const manager = new BackgroundTaskRegistry(logDir);
	const { shell, args } = getShellConfig();

	const child = spawn(shell, [...args, "sleep 10"], {
		stdio: ["pipe", "pipe", "pipe"],
	});

	const entry = manager.registerTask({
		command: "sleep 10",
		cwd: logDir,
		child,
	});

	assert.equal(entry.status, "running");

	const sendRes = manager.sendInput(entry.id, "some text");
	assert.equal(sendRes.success, true);

	const killRes = manager.killTask(entry.id);
	assert.equal(killRes.success, true);

	assert.equal(manager.getTask(entry.id)?.status, "killed");

	manager.cleanupAll();
});

void test("background log storage is deferred until use, including explicit log paths", async () => {
	const { existsSync, readFileSync, statSync } = await import("node:fs");
	const root = mkdtempSync(join(tmpdir(), "logician-background-lazy-"));
	const stateDir = join(root, "logs");
	const manager = new BackgroundTaskRegistry(stateDir);
	try {
		assert.equal(existsSync(stateDir), false);
		assert.deepEqual(manager.listTasks(), []);
		const reservation = manager.reserveSlot();
		manager.releaseSlot(reservation);
		manager.cleanupAll();
		assert.equal(existsSync(stateDir), false);
		const child = spawn(process.execPath, ["-e", "console.log('LAZY TASK')"], {
			stdio: ["pipe", "pipe", "pipe"],
		});
		const entry = manager.registerTask({
			command: "fixture",
			cwd: root,
			child,
			logFilePath: join(stateDir, "custom.log"),
		});
		await new Promise<void>(resolve => child.once("close", () => resolve()));
		await entry.closePromise;
		assert.equal(entry.outputError, undefined);
		assert.equal(readFileSync(entry.logFilePath, "utf8"), "LAZY TASK\n");
		if (process.platform !== "win32")
			assert.equal(statSync(stateDir).mode & 0o777, 0o700);
	} finally {
		manager.cleanupAll();
		rmSync(root, { recursive: true, force: true });
	}
});
