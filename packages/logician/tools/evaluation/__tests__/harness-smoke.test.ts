import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runHarnessSmoke } from "../smoke/suite.ts";

test("real CLI harness solves scripted tasks and independent graders reject false-success controls", async () => {
	const output = mkdtempSync(path.join(tmpdir(), "logician-ci-harness-smoke-"));
	try {
		const report = await runHarnessSmoke(output);
		expect(report.summary).toEqual({ passed: 12, failed: 0 });
		expect(report.positiveTrials.summary.passed).toBe(5);
		expect(report.negativeControls).toHaveLength(7);
		const blank = report.scenarios.find(s => s.id === "empty-reply-control");
		if (!blank) throw new Error("Missing empty reply control");
		expect(blank.inputTokensByRequest).toHaveLength(3);
		expect(blank.estimatedInputTokens).toBeGreaterThan(0);
		expect(blank.estimatedInputTokens).toBe(
			3 * (blank.inputTokensByRequest[0] ?? 0),
		);
		const tasks = report.scenarios.filter(s => s.expectedPass);
		// The isolated coding fixtures start near 3,050 tokens. Allow for path and prompt variation.
		for (const task of tasks)
			expect(task.inputTokensByRequest[0]).toBeLessThan(3600);
		expect(report.taskCost.estimatedInputTokens).toBe(
			tasks.reduce((sum, s) => sum + s.estimatedInputTokens, 0),
		);
		for (const control of report.negativeControls) {
			expect(control.trial.agentDeclaredComplete).toBe(
				control.id !== "turn-limit-control" &&
					control.id !== "empty-reply-control",
			);
			expect(control.trial.environmentGradedPass).toBe(false);
		}
	} finally {
		rmSync(output, { recursive: true, force: true });
	}
}, 30000);
