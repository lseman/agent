import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TerminalPool } from "../../utilities/terminal-pool.ts";

void test("persistent output applies backpressure and leaves the shell usable", async () => {
	const { statSync, rmSync } = await import("node:fs");
	const manager = new TerminalPool();
	let artifact: string | undefined;
	try {
		const result = await manager.execute(
			"backpressure",
			"head -c 4194304 /dev/zero",
			{ timeout: 5 },
		);
		assert.equal(result.status, "completed");
		artifact = result.details?.fullOutputPath as string;
		assert.ok(artifact);
		assert.equal(statSync(artifact).size, 4194304);
		assert.ok(result.content.length < 52 * 1024);
		const next = await manager.execute("backpressure", "printf ready", {
			timeout: 2,
		});
		assert.equal(next.content, "ready");
	} finally {
		await manager.closeAll();
		if (artifact) rmSync(artifact, { force: true });
	}
}, 10000);

void test("TerminalPool preserves environment variables across calls", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-term-env-"));
	const manager = new TerminalPool();

	const res1 = await manager.execute(
		"test-term",
		"export LOGICIAN_TEST_VAR='alpha_beta_123'",
		{ cwd },
	);
	assert.equal(res1.status, "completed");
	assert.equal(res1.exitCode, 0);

	const res2 = await manager.execute(
		"test-term",
		'echo "VAL=$LOGICIAN_TEST_VAR"',
		{ cwd },
	);
	assert.equal(res2.status, "completed");
	assert.equal(res2.exitCode, 0);
	assert.match(res2.content, /VAL=alpha_beta_123/);

	await manager.closeAll();
});

void test("TerminalPool preserves directory navigation across calls", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-term-dir-"));
	const manager = new TerminalPool();

	const res1 = await manager.execute(
		"dir-term",
		"mkdir -p my_sub_dir && cd my_sub_dir",
		{ cwd },
	);
	assert.equal(res1.status, "completed");

	const res2 = await manager.execute("dir-term", "pwd", { cwd });
	assert.equal(res2.status, "completed");
	assert.match(res2.content, /my_sub_dir/);

	await manager.closeAll();
});

void test("TerminalPool accurately captures exit codes", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-term-exit-"));
	const manager = new TerminalPool();

	const res1 = await manager.execute("exit-term", "exit 42 || false", { cwd });
	// in subshell { exit 42; } __LOGICIAN_EXIT=$?
	assert.equal(res1.exitCode, 42);
	assert.equal(res1.status, "failed");

	await manager.closeAll();
});

void test("pre-aborted terminal execution creates no shell and leaves a busy session alone", async () => {
	const manager = new TerminalPool();
	try {
		const result = await manager.execute("cancelled", "printf should-not-run", {
			signal: AbortSignal.abort(),
		});
		assert.equal(result.status, "aborted");
		assert.equal(manager.getTerminal("cancelled"), undefined);
		const session = manager.getOrCreate("busy");
		session.busy = true;
		const cancelled = await manager.execute("busy", "printf should-not-run", {
			signal: AbortSignal.abort(),
		});
		assert.equal(cancelled.status, "aborted");
		assert.equal(session.busy, true);
		assert.equal(manager.getTerminal("busy"), session);
	} finally {
		await manager.closeAll();
	}
});

void test("terminal abort retires the shell and late close preserves its replacement", async () => {
	const manager = new TerminalPool();
	const controller = new AbortController();
	try {
		const session = manager.getOrCreate("replace");
		const closed = new Promise<void>(resolve =>
			session.child.once("close", () => resolve()),
		);
		const result = await manager.execute(
			"replace",
			"export CANCELLED_STATE=dirty; printf ready; sleep 60",
			{
				signal: controller.signal,
				timeout: 5,
				onUpdate: output => {
					if (output.includes("ready")) controller.abort();
				},
			},
		);
		assert.equal(result.status, "aborted");
		assert.equal(result.signal, "SIGKILL");
		const replacement = manager.getOrCreate("replace");
		assert.notEqual(replacement.child.pid, session.child.pid);
		await closed;
		assert.equal(manager.getTerminal("replace"), replacement);
		const next = await manager.execute(
			"replace",
			'printf "state=%s" "$CANCELLED_STATE"',
			{ timeout: 2 },
		);
		assert.equal(next.status, "completed");
		assert.equal(next.content, "state=");
	} finally {
		await manager.closeAll();
	}
}, 10000);

void test("terminal timeout kills the old shell before accepting another command", async () => {
	const manager = new TerminalPool();
	try {
		const first = await manager.execute("timeout", "sleep 60", {
			timeout: 0.05,
		});
		assert.equal(first.status, "timed_out");
		assert.equal(manager.getTerminal("timeout"), undefined);
		const next = await manager.execute("timeout", "printf recovered", {
			timeout: 2,
		});
		assert.equal(next.status, "completed");
		assert.equal(next.content, "recovered");
	} finally {
		await manager.closeAll();
	}
}, 5000);

void test("terminal startup failure settles with an error and allows retry", async () => {
	const manager = new TerminalPool();
	try {
		const failed = await manager.execute("startup", "printf never", {
			cwd: "/nonexistent-logician-terminal-fixture",
			timeout: 2,
		});
		assert.equal(failed.status, "failed");
		assert.match(failed.content, /failed|exited/i);
		const next = await manager.execute("startup", "printf retried", {
			cwd: process.cwd(),
			timeout: 2,
		});
		assert.equal(next.status, "completed");
		assert.equal(next.content, "retried");
	} finally {
		await manager.closeAll();
	}
}, 5000);

void test("persistent command results retain stderr together with stdout and failure status", async () => {
	const manager = new TerminalPool();
	try {
		const result = await manager.execute(
			"diagnostics",
			"printf output; printf diagnostic >&2; false",
			{ timeout: 2 },
		);
		assert.equal(result.content, "outputdiagnostic");
		assert.equal(result.exitCode, 1);
		assert.equal(result.status, "failed");
	} finally {
		await manager.closeAll();
	}
});

void test("verbose persistent output is bounded and its full artifact is flushed without markers", async () => {
	const { readFileSync, rmSync } = await import("node:fs");
	const manager = new TerminalPool();
	let artifact: string | undefined;
	try {
		const result = await manager.execute(
			"verbose",
			'for ((i=0; i<6000; i++)); do printf "line-%04d\\n" "$i"; done; printf final-diagnostic >&2',
			{ timeout: 5 },
		);
		assert.equal(result.status, "completed");
		assert.ok(result.content.length < 52000);
		assert.match(result.content, /final-diagnostic/);
		assert.match(result.content, /Full output:/);
		artifact = result.details?.fullOutputPath as string;
		assert.ok(artifact);
		const complete = readFileSync(artifact, "utf8");
		assert.ok(complete.startsWith("line-0000\n"));
		assert.ok(complete.endsWith("line-5999\nfinal-diagnostic"));
		assert.equal(complete.length, 60016);
		assert.doesNotMatch(complete, /__LOGICIAN_DELIM_/);
	} finally {
		await manager.closeAll();
		if (artifact) rmSync(artifact);
	}
}, 10000);
