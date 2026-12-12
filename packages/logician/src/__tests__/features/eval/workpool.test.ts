import { expect, test } from "bun:test";
import { createKernelManager } from "../../../features/eval/kernel-manager.ts";
import { createWorkpoolTool } from "../../../features/eval/workpool-tool.ts";

test("workpool validates the entire batch before entering a kernel", async () => {
	const kernel = createKernelManager();
	let calls = 0;
	kernel.eval = async () => {
		calls++;
		return { status: "success", output: "unexpected" };
	};
	const tool = createWorkpoolTool({ kernel });
	const invalid = [
		null,
		{ language: "ruby", code: "puts 'wrong'" },
		{ language: "python", code: 42 },
		{ language: "python", code: " " },
		{ language: "js", code: "1", timeout_ms: 0 },
		{ language: "js", code: "1", timeout_ms: 1.5 },
		{ language: "js", code: "1", timeout_ms: 2147483648 },
		{ language: "python", code: "1", timeoutMs: 100 },
	];
	try {
		for (const item of invalid) {
			const result = await tool.execute(
				{ items: [{ language: "python", code: "print('first')" }, item] },
				{},
			);
			expect(typeof result === "string" ? result : result.content).toContain(
				"items[1]",
			);
			expect(typeof result === "string" ? false : result.isError).toBe(true);
		}
		const oversized = await tool.execute(
			{
				items: Array.from({ length: 33 }, () => ({
					language: "python",
					code: "1",
				})),
			},
			{},
		);
		expect(
			typeof oversized === "string" ? oversized : oversized.content,
		).toContain("1..32");
		expect(calls).toBe(0);
	} finally {
		await kernel.stop();
	}
});

test("workpool queues beyond kernel capacity, overlaps languages, and preserves input order", async () => {
	const kernel = createKernelManager({ maxConcurrent: 1 });
	const original = kernel.eval;
	const active = { python: 0, js: 0 };
	const peak = { python: 0, js: 0, total: 0 };
	kernel.eval = async options => {
		active[options.language]++;
		peak[options.language] = Math.max(
			peak[options.language],
			active[options.language],
		);
		peak.total = Math.max(peak.total, active.python + active.js);
		try {
			return await original(options);
		} finally {
			active[options.language]--;
		}
	};
	try {
		const items = Array.from({ length: 10 }, (_, index) => ({
			language: index % 2 ? "js" : "python",
			code: index % 2 ? `console.log(${index})` : `print(${index})`,
		}));
		const result = await createWorkpoolTool({ kernel }).execute({ items }, {});
		if (typeof result === "string") throw new Error(result);
		if (!result.details) throw new Error("Missing workpool details");
		expect(result.isError).toBe(false);
		expect(result.details?.success).toBe(10);
		expect(
			(result.details.results as Array<{ output: string }>).map(
				item => item.output,
			),
		).toEqual(items.map((_, index) => String(index)));
		expect(peak).toEqual({ python: 1, js: 1, total: 2 });
	} finally {
		await kernel.stop();
	}
});

test("workpool honors timeout_ms and continues queued evaluations with fresh state", async () => {
	const kernel = createKernelManager();
	try {
		const result = await createWorkpoolTool({ kernel }).execute(
			{
				items: [
					{
						language: "python",
						code: "import time; time.sleep(30)",
						timeout_ms: 100,
					},
					{ language: "js", code: "console.log('other language')" },
					{ language: "python", code: "print('fresh')" },
				],
			},
			{},
		);
		if (typeof result === "string") throw new Error(result);
		if (!result.details) throw new Error("Missing workpool details");
		expect(result.isError).toBe(true);
		expect(
			(result.details.results as Array<{ status: string }>).map(
				item => item.status,
			),
		).toEqual(["timeout", "success", "success"]);
		expect(result.details?.failed).toBe(1);
		expect(result.content).toContain("100ms");
		expect(result.content).toContain("fresh");
	} finally {
		await kernel.stop();
	}
});

test("workpool cancellation never admits queued same-language items", async () => {
	const kernel = createKernelManager();
	const entered = Promise.withResolvers<void>();
	let calls = 0;
	kernel.eval = async options => {
		calls++;
		const aborted = new Promise<void>(resolve =>
			options.signal?.addEventListener("abort", () => resolve(), {
				once: true,
			}),
		);
		entered.resolve();
		await aborted;
		return { status: "error", output: "", error: "Evaluation aborted" };
	};
	const controller = new AbortController();
	try {
		const pending = createWorkpoolTool({ kernel }).execute(
			{
				items: Array.from({ length: 3 }, () => ({
					language: "python",
					code: "print('work')",
				})),
			},
			{ signal: controller.signal },
		);
		await entered.promise;
		controller.abort();
		const result = await pending;
		if (typeof result === "string") throw new Error(result);
		if (!result.details) throw new Error("Missing workpool details");
		expect(calls).toBe(1);
		expect(result.details?.failed).toBe(3);
		expect(result.details?.total).toBe(3);
		expect(result.isError).toBe(true);
	} finally {
		controller.abort();
		await kernel.stop();
	}
});
