import { expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import { createKernelManager } from "../../../features/eval/kernel-manager.ts";

async function until(check: () => boolean) {
	const end = Date.now() + 3000;
	while (!check()) {
		if (Date.now() > end) throw new Error("Kernel request did not start");
		await Bun.sleep(2);
	}
}

test("independent callers queue at shared kernel capacity and retain FIFO state", async () => {
	const kernel = createKernelManager({ maxConcurrent: 1 });
	try {
		const results = await Promise.all(
			Array.from({ length: 8 }, () =>
				kernel.eval({
					language: "python",
					code: `counter = globals().get('counter', 0) + 1; print(counter)`,
				}),
			),
		);
		expect(results.map(result => result.status)).toEqual(
			Array(8).fill("success"),
		);
		expect(results.map(result => result.output.trim())).toEqual(
			Array.from({ length: 8 }, (_, index) => String(index + 1)),
		);
	} finally {
		await kernel.stop();
	}
});

test("queued cancellation, queue saturation, and admission deadlines do not reset active work", async () => {
	const kernel = createKernelManager({ maxConcurrent: 1, maxQueued: 1 });
	const controller = new AbortController();
	try {
		await kernel.eval({ language: "python", code: "retained = 42" });
		const pid = kernel.pythonState().pid;
		const first = kernel.eval({
			language: "python",
			code: "import time; time.sleep(0.25); print(retained)",
		});
		await until(() => kernel.pythonState().requestCount === 2);
		const cancelled = kernel.eval({
			language: "python",
			code: "retained = 0",
			signal: controller.signal,
		});
		const full = await kernel.eval({
			language: "python",
			code: "retained = -1",
		});
		expect(full.error).toContain("queue is full");
		controller.abort();
		expect((await cancelled).error).toContain("before execution");
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
		const deadline = await kernel.eval({
			language: "python",
			code: "retained = -2",
			timeoutMs: 20,
		});
		expect(deadline.status).toBe("timeout");
		expect(deadline.error).toContain("before execution");
		expect(kernel.pythonState().pid).toBe(pid);
		expect((await first).output.trim()).toBe("42");
		expect(
			(
				await kernel.eval({ language: "python", code: "print(retained)" })
			).output.trim(),
		).toBe("42");
	} finally {
		controller.abort();
		await kernel.stop();
	}
});

test("manager shutdown cancels active and queued evaluations and closes admission", async () => {
	const kernel = createKernelManager({ maxConcurrent: 1 });
	const first = kernel.eval({
		language: "python",
		code: "import time; time.sleep(30)",
	});
	await until(() => kernel.pythonState().requestCount === 1);
	const pid = kernel.pythonState().pid;
	const queued = kernel.eval({ language: "python", code: "print('queued')" });
	try {
		await kernel.stop();
		expect((await first).status).toBe("error");
		expect((await queued).error).toContain("before execution");
		expect(kernel.pythonState().requestCount).toBe(1);
		if (pid && process.platform !== "win32")
			expect(() => process.kill(pid, 0)).toThrow();
		expect(
			(await kernel.eval({ language: "python", code: "print('late')" })).error,
		).toContain("stopped accepting");
	} finally {
		await kernel.stop();
	}
});

test("an upstream deadline retains its actual duration instead of the configured evaluation budget", async () => {
	const { CancellationError } = await import(
		"../../../engine/lifecycle/cancellation-scope.ts"
	);
	const kernel = createKernelManager();
	const controller = new AbortController();
	try {
		const pending = kernel.eval({
			language: "python",
			code: "import time; time.sleep(30)",
			timeoutMs: 10000,
			signal: controller.signal,
		});
		await until(() => kernel.pythonState().requestCount === 1);
		controller.abort(
			new CancellationError(
				"Outer tool timed out after 25ms",
				"timeout",
				"outer tool",
			),
		);
		const result = await pending;
		expect(result.status).toBe("timeout");
		expect(result.error).toContain("Outer tool timed out after 25ms");
		expect(result.error).not.toContain("10000ms");
	} finally {
		controller.abort();
		await kernel.stop();
	}
});
