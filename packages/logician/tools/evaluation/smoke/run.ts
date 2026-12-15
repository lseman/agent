import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runHarnessSmoke } from "./suite.ts";

const output = process.argv[2]
	? path.resolve(process.argv[2])
	: mkdtempSync(path.join(tmpdir(), "logician-harness-smoke-"));
try {
	const report = await runHarnessSmoke(output);
	console.log(
		`Scripted harness reliability: ${report.summary.passed}/${report.scenarios.length} expected outcomes matched. Report: ${path.join(output, "smoke-report.json")}`,
	);
	const { taskCost, positiveTrials } = report;
	console.log(
		`Scripted coding tasks solved ${positiveTrials.summary.passed}/${positiveTrials.trials.length} in ${taskCost.providerCalls} requests with ${taskCost.estimatedInputTokens} estimated input tokens (${taskCost.encoding}).`,
	);
	if (report.summary.failed) process.exitCode = 1;
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
