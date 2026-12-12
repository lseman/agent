// ── hub process manager tests ────────────────────────────────────────────────

import { expect, test } from "bun:test";
import {
	type HubConfig,
	HubProcessManager,
} from "../../../features/hub/process-manager.ts";

test("creates manager with default config", () => {
	const mgr = new HubProcessManager();
	expect(mgr).toBeDefined();
});

test("creates manager with custom config", () => {
	const config: HubConfig = {
		defaultTimeoutMs: 5000,
		readinessTimeoutMs: 10000,
		stateDir: "/tmp/test-hub",
	};
	const mgr = new HubProcessManager(config);
	expect(mgr).toBeDefined();
});

test("ps returns empty list initially", () => {
	const mgr = new HubProcessManager();
	const states = mgr.ps();
	expect(states).toEqual([]);
});

test("describe returns null for unknown process", () => {
	const mgr = new HubProcessManager();
	const state = mgr.describe("nonexistent");
	expect(state).toBeNull();
});

test("logs returns null for unknown process", () => {
	const mgr = new HubProcessManager();
	const result = mgr.logs("nonexistent");
	expect(result).toBeNull();
});

test("stop returns error for unknown process", async () => {
	const mgr = new HubProcessManager();
	const res = await mgr.stop("nonexistent");
	expect(res.success).toBe(false);
	expect(res.message).toContain("not found");
});

test("restart throws for unknown process", async () => {
	const mgr = new HubProcessManager();
	await expect(mgr.restart("nonexistent")).rejects.toThrow();
});

test("send returns error for unknown process", () => {
	const mgr = new HubProcessManager();
	const res = mgr.send("nonexistent", "hello");
	expect(res.success).toBe(false);
	expect(res.message).toContain("not found");
});

test("wait returns error for unknown process", async () => {
	const mgr = new HubProcessManager();
	const res = await mgr.wait("nonexistent");
	expect(res.success).toBe(false);
	expect(res.message).toContain("not found");
});

test("cleanupAll works with no processes", () => {
	const mgr = new HubProcessManager();
	mgr.cleanupAll(); // Should not throw
	expect(true).toBe(true);
});

test("ps list after stop is empty", async () => {
	const mgr = new HubProcessManager();
	// Stop non-existent process
	await mgr.stop("test");
	const states = mgr.ps();
	expect(states).toEqual([]);
});

test("natural process exit updates state and settles exit waits", async () => {
	const { mkdtempSync, rmSync } = await import("node:fs");
	const root = mkdtempSync("/tmp/logician-hub-exit-");
	const manager = new HubProcessManager({ stateDir: root });
	try {
		await manager.start({
			name: "exit",
			application: process.execPath,
			args: ["-e", "process.exit(7)"],
		});
		const result = await manager.wait("exit", { for: "exit", timeout: 2 });
		expect(result.success).toBe(true);
		expect(result.state?.status).toBe("exited");
		expect(result.state?.exitCode).toBe(7);
	} finally {
		manager.cleanupAll();
		rmSync(root, { recursive: true, force: true });
	}
});

test("spawn errors are recorded instead of becoming unhandled events", async () => {
	const manager = new HubProcessManager();
	try {
		await manager.start({
			name: "missing",
			application: "/nonexistent-logician-process",
			ready: { log: "READY", timeout: 1 },
		});
		expect(manager.describe("missing")?.status).toBe("failed");
	} finally {
		manager.cleanupAll();
	}
});

test("pattern waits do not succeed merely because the process is running", async () => {
	const { mkdtempSync, rmSync } = await import("node:fs");
	const root = mkdtempSync("/tmp/logician-hub-pattern-");
	const manager = new HubProcessManager({ stateDir: root });
	try {
		await manager.start({
			name: "pattern",
			application: process.execPath,
			args: [
				"-e",
				'setTimeout(() => console.log("MARKER"), 100); setTimeout(() => {}, 60000)',
			],
		});
		expect(
			(await manager.wait("pattern", { pattern: "MARKER", timeout: 0.02 }))
				.success,
		).toBe(false);
		expect(
			(await manager.wait("pattern", { pattern: "MARKER", timeout: 2 }))
				.success,
		).toBe(true);
		expect(manager.logs("pattern", { cursor: 0 })?.lines.join("\n")).toContain(
			"MARKER",
		);
		await manager.stop("pattern");
	} finally {
		manager.cleanupAll();
		rmSync(root, { recursive: true, force: true });
	}
});

test("large process output has a bounded preview and complete disk log", async () => {
	const { mkdtempSync, rmSync, readFileSync } = await import("node:fs");
	const root = mkdtempSync("/tmp/logician-hub-large-output-");
	const manager = new HubProcessManager({ stateDir: root });
	try {
		await manager.start({
			name: "large",
			application: process.execPath,
			args: [
				"-e",
				'process.stdout.write("line\\n".repeat(12050) + "x".repeat(2000000) + "TAIL")',
			],
		});
		expect(
			(await manager.wait("large", { for: "exit", timeout: 5 })).success,
		).toBe(true);
		const logs = manager.logs("large", { cursor: 0 });
		expect(logs?.truncated).toBe(true);
		expect(logs?.droppedLines).toBe(12050);
		expect(logs?.lines.join("\n").length).toBeLessThanOrEqual(1048576);
		expect(logs?.lines.at(-1)?.endsWith("TAIL")).toBe(true);
		if (!logs) throw new Error("Missing process logs");
		const expected = 12050 * 5 + 2000000 + 4;
		const deadline = Date.now() + 2000;
		let disk = Buffer.alloc(0);
		do {
			disk = readFileSync(logs.logPath);
			if (disk.length === expected) break;
			await Bun.sleep(5);
		} while (Date.now() < deadline);
		expect(disk.length).toBe(expected);
		expect(disk.subarray(-4).toString()).toBe("TAIL");
		expect(logs.logError).toBeUndefined();
	} finally {
		manager.cleanupAll();
		rmSync(root, { recursive: true, force: true });
	}
});

test("pre-aborted process startup never spawns a child", async () => {
	const manager = new HubProcessManager();
	await expect(
		manager.start(
			{ name: "aborted", application: "/nonexistent", cwd: "/nonexistent" },
			{ signal: AbortSignal.abort() },
		),
	).rejects.toThrow();
	expect(manager.ps()).toEqual([]);
});

test("aborting pending readiness terminates startup and rejects its promise", async () => {
	const { mkdtempSync, rmSync } = await import("node:fs");
	const root = mkdtempSync("/tmp/logician-hub-start-abort-");
	const manager = new HubProcessManager({ stateDir: root });
	const controller = new AbortController();
	const work = manager.start(
		{
			name: "starting",
			application: process.execPath,
			args: ["-e", 'console.log("BOOT"); setTimeout(() => {}, 60000)'],
			ready: { log: "NEVER", timeout: 60 },
		},
		{ signal: controller.signal },
	);
	const rejected = work.then(
		() => {
			throw new Error("Startup unexpectedly succeeded");
		},
		error => error,
	);
	try {
		const deadline = Date.now() + 2000;
		while (
			!manager
				.logs("starting", { cursor: 0 })
				?.lines.join("\n")
				.includes("BOOT") &&
			Date.now() < deadline
		)
			await Bun.sleep(5);
		expect(manager.logs("starting", { cursor: 0 })?.lines.join("\n")).toContain(
			"BOOT",
		);
		const pid = manager.describe("starting")?.pid;
		controller.abort();
		expect(await rejected).toMatchObject({ name: "AbortError" });
		expect(manager.describe("starting")?.status).toBe("failed");
		if (!pid) throw new Error("Missing startup PID");
		expect(() => process.kill(pid, 0)).toThrow();
	} finally {
		controller.abort();
		await work.catch(() => {});
		manager.cleanupAll();
		rmSync(root, { recursive: true, force: true });
	}
}, 4000);

test("tool cancellation settles a process wait without killing the named process", async () => {
	const { createHubTool } = await import("../../../features/hub/hub-tool.ts");
	const { mkdtempSync, rmSync } = await import("node:fs");
	const root = mkdtempSync("/tmp/logician-hub-wait-abort-");
	const manager = new HubProcessManager({ stateDir: root });
	const controller = new AbortController();
	try {
		await manager.start({
			name: "running",
			application: process.execPath,
			args: ["-e", "setTimeout(() => {}, 60000)"],
		});
		const tool = createHubTool({ manager });
		const waiting = tool.execute(
			{ op: "wait", name: "running", pattern: "NEVER", timeout: 60 },
			{ cwd: root, signal: controller.signal },
		);
		controller.abort();
		const result = await waiting;
		expect(result).toMatchObject({
			isError: true,
			content: "Process wait aborted.",
		});
		expect(manager.describe("running")?.status).toBe("running");
		await manager.stop("running");
	} finally {
		manager.cleanupAll();
		rmSync(root, { recursive: true, force: true });
	}
}, 3000);

test("manager close drains owned processes and preserves explicit detached launches", async () => {
	const { mkdtempSync, rmSync } = await import("node:fs");
	const root = mkdtempSync("/tmp/logician-hub-manager-close-");
	const manager = new HubProcessManager({ stateDir: root });
	try {
		for (const detached of [false, true])
			await manager.start({
				name: detached ? "detached" : "owned",
				application: process.execPath,
				args: ["-e", 'console.log("READY"); setInterval(() => {}, 1000)'],
				ready: { log: "READY", timeout: 2 },
				detached,
			});
		const closing = manager.close();
		expect(manager.close()).toBe(closing);
		await closing;
		expect(manager.describe("owned")?.status).toBe("killed");
		expect(manager.describe("detached")?.status).toBe("ready");
		const pid = manager.describe("detached")?.pid;
		if (!pid) throw new Error("Missing detached child");
		expect(() => process.kill(pid, 0)).not.toThrow();
		await expect(
			manager.start({ name: "late", application: process.execPath }),
		).rejects.toThrow("stopped accepting");
		await manager.stop("detached");
	} finally {
		manager.cleanupAll();
		rmSync(root, { recursive: true, force: true });
	}
});

test("state storage is created only for a valid admitted launch", async () => {
	const { existsSync, mkdtempSync, rmSync, statSync } = await import("node:fs");
	const { join } = await import("node:path");
	const root = mkdtempSync("/tmp/logician-hub-lazy-");
	const stateDir = join(root, "state");
	const manager = new HubProcessManager({ stateDir });
	try {
		expect(existsSync(stateDir)).toBe(false);
		expect(manager.ps()).toEqual([]);
		expect(manager.describe("missing")).toBeNull();
		await expect(
			manager.start({ name: "bad/name", application: process.execPath }),
		).rejects.toThrow();
		await expect(
			manager.start(
				{ name: "cancelled", application: process.execPath },
				{ signal: AbortSignal.abort() },
			),
		).rejects.toThrow();
		expect(existsSync(stateDir)).toBe(false);
		await manager.start({
			name: "real",
			application: process.execPath,
			args: ["-e", "console.log('LAZY READY'); setInterval(() => {}, 1000)"],
			ready: { log: "LAZY READY", timeout: 2 },
		});
		expect(existsSync(join(stateDir, "logs", "real.log"))).toBe(true);
		if (process.platform !== "win32")
			expect(statSync(stateDir).mode & 0o777).toBe(0o700);
		expect(manager.describe("real")?.status).toBe("ready");
	} finally {
		await manager.close();
		rmSync(root, { recursive: true, force: true });
	}
});
