import { expect, test } from "bun:test";
import { ToolRegistry } from "@logician/log-core/tools/registry";
import { createEvalTool } from "../../../features/eval/eval-tool.ts";
import { createKernelManager } from "../../../features/eval/kernel-manager.ts";

test("registry sees eval exceptions and deadlines as tool failures, then accepts a clean success", async () => {
	const kernel = createKernelManager();
	const registry = new ToolRegistry({ cache: null });
	registry.register(createEvalTool({ kernel }));
	const execute = (id: string, code: string, timeout_ms?: number) =>
		registry.execute({
			id,
			name: "eval",
			arguments: JSON.stringify({
				language: "python",
				code,
				...(timeout_ms ? { timeout_ms } : {}),
			}),
		});
	try {
		const failed = await execute(
			"failure",
			"raise ValueError('actual failure')",
		);
		expect(failed.isError).toBe(true);
		expect(failed.content).toContain("actual failure");
		const deadline = await execute(
			"timeout",
			"import time; time.sleep(30)",
			100,
		);
		expect(deadline.isError).toBe(true);
		expect(deadline.content).toContain("timed out after 100ms");
		const success = await execute("success", "print('ok')");
		expect(success.isError).not.toBe(true);
		expect(success.content).toBe("ok");
	} finally {
		await kernel.stop();
	}
});

test("invalid eval arguments cannot coerce code, reset state, or enter a kernel", async () => {
	const kernel = createKernelManager();
	await kernel.eval({ language: "python", code: "retained = 42" });
	const original = kernel.eval;
	let calls = 0;
	let coerced = false;
	kernel.eval = async options => {
		calls++;
		return original(options);
	};
	const tool = createEvalTool({ kernel });
	try {
		for (const args of [
			{ language: "python" },
			{
				language: "python",
				code: {
					toString: () => {
						coerced = true;
						return "retained = 0";
					},
				},
			},
			{ language: "ruby", code: "puts 'wrong language'" },
			{ language: "python", code: "retained = 0", reset: "false" },
			{ language: "python", code: "retained = 0", timeout_ms: "100" },
			{ language: "python", code: "retained = 0", timeout_ms: 0 },
		]) {
			const result = await tool.execute(args, {});
			expect(typeof result === "string" ? false : result.isError).toBe(true);
		}
		expect(calls).toBe(0);
		expect(coerced).toBe(false);
		expect(
			(
				await original({ language: "python", code: "print(retained)" })
			).output.trim(),
		).toBe("42");
	} finally {
		await kernel.stop();
	}
});

test("large eval results stay bounded when artifact storage is unavailable", async () => {
	const kernel = createKernelManager();
	const original = kernel.eval;
	kernel.eval = async () => ({ status: "success", output: "x".repeat(40000) });
	try {
		const output = await createEvalTool({ kernel }).execute(
			{ language: "js", code: "ignored" },
			{},
		);
		const text = typeof output === "string" ? output : output.content;
		expect(text.length).toBeLessThan(18000);
		expect(text).toContain("Output truncated");
	} finally {
		kernel.eval = original;
		await kernel.stop();
	}
});
