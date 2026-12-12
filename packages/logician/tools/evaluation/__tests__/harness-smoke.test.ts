import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runHarnessSmoke } from "../smoke/suite.ts";

test("real CLI harness solves scripted tasks and independent graders reject false-success controls", async () => {
	const output = mkdtempSync(path.join(tmpdir(), "logician-ci-harness-smoke-"));
	try {
		const report = await runHarnessSmoke(output);
		expect(report.summary).toEqual({ passed: 10, failed: 0 });
		expect(report.positiveTrials.summary.passed).toBe(4);
		expect(report.negativeControls).toHaveLength(6);
		for (const control of report.negativeControls) {
			expect(control.trial.agentDeclaredComplete).toBe(
				control.id !== "turn-limit-control",
			);
			expect(control.trial.environmentGradedPass).toBe(false);
		}
	} finally {
		rmSync(output, { recursive: true, force: true });
	}
}, 30000);
