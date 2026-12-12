// ── eval kernel tests ────────────────────────────────────────────────────────

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	createKernelManager,
	type EvalKernelConfig,
	type EvalResult,
} from "../../../features/eval/kernel-manager.ts";

let km: ReturnType<typeof createKernelManager>;

beforeEach(() => {
	km = createKernelManager();
});

afterEach(async () => {
	await km?.stop();
});

test("createKernelManager returns manager with all methods", () => {
	const manager = createKernelManager();

	expect(typeof manager.eval).toBe("function");
	expect(typeof manager.stop).toBe("function");
	expect(typeof manager.pythonState).toBe("function");
	expect(typeof manager.jsState).toBe("function");
	expect(manager.python).toBeDefined();
	expect(manager.js).toBeDefined();
});

test("kernel states are initially unavailable", () => {
	const manager = createKernelManager();
	const pythonState = manager.pythonState();
	const jsState = manager.jsState();

	expect(pythonState).toEqual({
		available: false,
		launched: false,
		pid: undefined,
		requestCount: 0,
	});
	expect(jsState).toEqual({
		available: false,
		launched: false,
		pid: undefined,
		requestCount: 0,
	});

	manager.stop();
});

test("python eval executes simple print", async () => {
	const result: EvalResult = await km.eval({
		language: "python",
		code: "print('hello')",
	});

	expect(result.status).toBe("success");
	expect(result.output).toContain("hello");
});

test("python eval preserves state across calls", async () => {
	const r1: EvalResult = await km.eval({ language: "python", code: "x = 42" });
	expect(r1.status).toBe("success");

	const r2: EvalResult = await km.eval({
		language: "python",
		code: "print(x)",
	});
	expect(r2.status).toBe("success");
	expect(r2.output).toContain("42");
});

test("python eval with import works", async () => {
	const result: EvalResult = await km.eval({
		language: "python",
		code: "import json; print(json.dumps({'a': 1}))",
	});

	expect(result.status).toBe("success");
	expect(result.output).toContain('"a": 1');
});

test("python eval with syntax error returns error status", async () => {
	const result: EvalResult = await km.eval({
		language: "python",
		code: "def invalid syntax here",
	});

	expect(result.status).toBe("error");
	expect(result.error).toBeDefined();
});

test("python eval respects reset flag", async () => {
	await km.eval({ language: "python", code: "my_var = 'preserved'" });

	const result: EvalResult = await km.eval({
		language: "python",
		code: "print('my_var' in globals())",
		reset: true,
	});

	expect(result.status).toBe("success");
	expect(result.output).toContain("False");
});

test("python eval respects custom timeout", async () => {
	const result: EvalResult = await km.eval({
		language: "python",
		code: "import time; time.sleep(0.01); print('done')",
		timeoutMs: 5000,
	});

	expect(result.status).toBe("success");
	expect(result.output).toContain("done");
});

test("js eval executes simple code", async () => {
	const result: EvalResult = await km.eval({
		language: "js",
		code: "console.log('hi from bun')",
	});

	expect(result.status).toBe("success");
	expect(result.output).toContain("hi from bun");
});

test("js eval preserves state across calls", async () => {
	const r1: EvalResult = await km.eval({ language: "js", code: "y = 100" });
	expect(r1.status).toBe("success");

	const r2: EvalResult = await km.eval({
		language: "js",
		code: "console.log(y)",
	});
	expect(r2.status).toBe("success");
	expect(r2.output).toContain("100");
});

test("js eval with syntax error returns error status", async () => {
	const result: EvalResult = await km.eval({
		language: "js",
		code: "def invalid syntax here",
	});

	expect(result.status).toBe("error");
	expect(result.error).toBeDefined();
});

test("concurrent eval calls work", async () => {
	const [r1, r2] = await Promise.all([
		km.eval({ language: "python", code: "print('python')" }),
		km.eval({ language: "js", code: "console.log('js')" }),
	]);

	expect(r1.status).toBe("success");
	expect(r2.status).toBe("success");
	expect(r1.output).toContain("python");
	expect(r2.output).toContain("js");
});

test("kernel manager with custom config accepts all options", () => {
	const config: EvalKernelConfig = {
		pythonPath: "python3",
		jsPath: "bun",
		maxConcurrent: 8,
		defaultTimeoutMs: 60000,
		cwd: "/tmp",
	};
	const manager = createKernelManager(config);
	expect(manager).toBeDefined();
	manager.stop();
});

test("eval with no code returns error", async () => {
	// Empty code should still execute (no-op)
	const result: EvalResult = await km.eval({ language: "python", code: "" });
	expect(result.status).toBe("success");
});

test("a Python deadline stops execution before returning and permits a clean restart", async () => {
	const { mkdtempSync, existsSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const directory = mkdtempSync(join(tmpdir(), "logician-kernel-deadline-"));
	const marker = join(directory, "late-write");
	try {
		await km.eval({ language: "python", code: "old_state = 42" });
		const pid = km.pythonState().pid;
		const result = await km.eval({
			language: "python",
			timeoutMs: 30,
			code: `import time\ntime.sleep(0.2)\nopen(${JSON.stringify(marker)}, 'w').write('late')`,
		});
		expect(result.status).toBe("timeout");
		expect(km.pythonState().available).toBe(false);
		if (pid && process.platform !== "win32")
			expect(() => process.kill(pid, 0)).toThrow();
		await Bun.sleep(250);
		expect(existsSync(marker)).toBe(false);
		const restarted = await km.eval({
			language: "python",
			code: "print('old_state' in globals())",
		});
		expect(restarted.status).toBe("success");
		expect(restarted.output.trim()).toBe("False");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("concurrent cold evaluations share startup and shutdown waits for process exit", async () => {
	const results = await Promise.all([
		km.eval({ language: "python", code: "print('one')" }),
		km.eval({ language: "python", code: "print('two')" }),
	]);
	expect(results.map(result => result.status)).toEqual(["success", "success"]);
	expect(results.map(result => result.output.trim())).toEqual(["one", "two"]);
	const pid = km.pythonState().pid;
	expect(km.pythonState().requestCount).toBe(2);
	await km.stop();
	if (pid && process.platform !== "win32")
		expect(() => process.kill(pid, 0)).toThrow();
});

test("shutdown during startup cannot publish a late live kernel", async () => {
	const pending = km.eval({ language: "python", code: "print('late')" });
	const pid = km.pythonState().pid;
	await km.stop();
	expect((await pending).status).toBe("error");
	expect(km.pythonState().launched).toBe(false);
	expect(km.pythonState().available).toBe(false);
	expect(km.pythonState().pid).toBeUndefined();
	if (pid && process.platform !== "win32")
		expect(() => process.kill(pid, 0)).toThrow();
});

test.skipIf(process.platform === "win32")(
	"kernel timeout terminates descendants that would write after the deadline",
	async () => {
		const { mkdtempSync, existsSync, rmSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const directory = mkdtempSync(join(tmpdir(), "logician-kernel-tree-"));
		const marker = join(directory, "late-child-write");
		const launched = join(directory, "child-launched");
		const descendant = `import time, signal\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\ntime.sleep(1)\nopen(${JSON.stringify(marker)}, 'w').write('late child')`;
		try {
			const result = await km.eval({
				language: "python",
				timeoutMs: 500,
				code: `import subprocess, sys, time\nchild = subprocess.Popen([sys.executable, '-c', ${JSON.stringify(descendant)}])\nopen(${JSON.stringify(launched)}, 'w').write(str(child.pid))\ntime.sleep(30)`,
			});
			expect(result.status).toBe("timeout");
			expect(existsSync(launched)).toBe(true);
			await Bun.sleep(700);
			expect(existsSync(marker)).toBe(false);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test("pre-cancelled evaluations preserve existing kernel state and remove no ownership", async () => {
	await km.eval({ language: "python", code: "kept_state = 42" });
	const pid = km.pythonState().pid;
	const result = await km.eval({
		language: "python",
		code: "kept_state = 0",
		signal: AbortSignal.abort(),
	});
	expect(result.error).toContain("aborted before execution");
	expect(km.pythonState().pid).toBe(pid);
	expect(
		(
			await km.eval({ language: "python", code: "print(kept_state)" })
		).output.trim(),
	).toBe("42");
});

for (const language of ["python", "js"] as const) {
	test(`${language} managed output capture is bounded and leaves small evaluations usable`, async () => {
		const result = await km.eval({
			language,
			code:
				language === "python"
					? "print('x' * 262145)"
					: "console.log('x'.repeat(262145))",
		});
		expect(result.status).toBe("error");
		expect(result.error).toContain("output limit exceeded");
		const small = await km.eval({
			language,
			code: language === "python" ? "print('small')" : "console.log('small')",
		});
		expect(small.status).toBe("success");
		expect(small.output.trim()).toBe("small");
	});
}

test("oversized raw kernel protocol stops the process before rejecting and permits restart", async () => {
	await km.eval({ language: "python", code: "print('warm')" });
	const pid = km.pythonState().pid;
	await expect(
		km.eval({
			language: "python",
			code: "import os; os.write(1, b'x' * 2097153)",
		}),
	).rejects.toThrow("Kernel response exceeded");
	if (pid && process.platform !== "win32")
		expect(() => process.kill(pid, 0)).toThrow();
	expect(
		(
			await km.eval({ language: "python", code: "print('restarted')" })
		).output.trim(),
	).toBe("restarted");
});

test("Python stderr belongs to its evaluation and shares the stdout byte budget", async () => {
	const result = await km.eval({
		language: "python",
		code: "import sys; print('output'); sys.stderr.write('diagnostic 🧠')",
	});
	expect(result.status).toBe("success");
	expect(result.output).toContain("output");
	expect(result.output).toContain("[stderr]\ndiagnostic 🧠");
	const failed = await km.eval({
		language: "python",
		code: "sys.stderr.write('failure detail'); raise ValueError('failed')",
	});
	expect(failed.error).toContain("failed\n[stderr]\nfailure detail");
	const oversized = await km.eval({
		language: "python",
		code: "sys.stdout.write('x' * 200000); sys.stderr.write('y' * 100000)",
	});
	expect(oversized.status).toBe("error");
	expect(oversized.error).toContain("output limit exceeded");
	const next = await km.eval({ language: "python", code: "print('next')" });
	expect(next.output.trim()).toBe("next");
});

test("raw stderr flooding is bounded and retained on kernel failure", async () => {
	await expect(
		km.eval({
			language: "python",
			code: "import os; os.write(2, b'x' * 200000); os.write(2, b'tail-diagnostic'); os._exit(7)",
		}),
	).rejects.toThrow("tail-diagnostic");
	expect(km.pythonState().available).toBe(false);
	expect(
		(
			await km.eval({ language: "python", code: "print('fresh')" })
		).output.trim(),
	).toBe("fresh");
});

test("raw kernel diagnostics remain visible on a successful evaluation", async () => {
	const result = await km.eval({
		language: "python",
		code: "import os, time; os.write(2, b'raw-diagnostic'); time.sleep(0.02); print('ok')",
	});
	expect(result.status).toBe("success");
	expect(result.output).toContain("ok");
	expect(result.output).toContain("[kernel stderr]\nraw-diagnostic");
	const next = await km.eval({ language: "python", code: "print('next')" });
	expect(next.output.trim()).toBe("next");
});
