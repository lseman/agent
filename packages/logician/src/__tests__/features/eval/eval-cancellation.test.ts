import { expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import { createEvalTool } from "../../../features/eval/eval-tool.ts";
import { createKernelManager } from "../../../features/eval/kernel-manager.ts";
import { createWorkpoolTool } from "../../../features/eval/workpool-tool.ts";

test("eval and workpool respect tool cancellation without executing or resetting existing state", async () => {
	const kernel = createKernelManager();
	try {
		await kernel.eval({ language: "python", code: "retained = 42" });
		const signal = AbortSignal.abort();
		for (const [tool, args] of [
			[
				createEvalTool({ kernel }),
				{ language: "python", code: "retained = 0" },
			],
			[
				createWorkpoolTool({ kernel }),
				{ items: [{ language: "python", code: "retained = 0" }] },
			],
		] as const) {
			const result = await tool.execute(args, { signal });
			expect(typeof result === "string" ? result : result.content).toContain(
				"aborted before execution",
			);
		}
		const controller = new AbortController();
		expect(
			(
				await kernel.eval({
					language: "python",
					code: "print(retained)",
					signal: controller.signal,
				})
			).output.trim(),
		).toBe("42");
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	} finally {
		await kernel.stop();
	}
});
