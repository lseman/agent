import type { EvalReport, EvalTrial } from "../contracts/types.ts";
import { EVAL_SCHEMA_VERSION } from "../contracts/types.ts";

export function buildReport(trials: EvalTrial[]): EvalReport {
	const durations = trials
		.map(trial => trial.metrics.durationMs)
		.sort((a, b) => a - b);
	const passed = trials.filter(trial => trial.environmentGradedPass).length;
	const middle = Math.floor(durations.length / 2);
	const medianDurationMs =
		durations.length === 0
			? 0
			: durations.length % 2
				? (durations[middle] ?? 0)
				: Math.round(
						((durations[middle - 1] ?? 0) + (durations[middle] ?? 0)) / 2,
					);
	return {
		schemaVersion: EVAL_SCHEMA_VERSION,
		generatedAt: new Date().toISOString(),
		trials,
		summary: {
			passed,
			failed: trials.length - passed,
			passRate: trials.length === 0 ? 0 : passed / trials.length,
			medianDurationMs,
		},
	};
}

export function reportMarkdown(report: EvalReport): string {
	const cell = (value: string): string =>
		value.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
	const lines = [
		"# Logician agent evaluation",
		"",
		`Generated: ${report.generatedAt}`,
		"",
		`Environment-graded pass rate: **${report.summary.passed}/${report.trials.length} (${(report.summary.passRate * 100).toFixed(1)}%)**`,
		`Median duration: **${report.summary.medianDurationMs} ms**`,
		"",
		"| Task | Trial | Mode | Environment | Agent declaration | Duration | Model |",
		"|---|---|---|---:|---:|---:|---|",
	];
	for (const trial of report.trials) {
		lines.push(
			`| ${cell(trial.taskId)} | ${cell(trial.trialId)} | ${trial.mode ?? "execution"} | ${trial.environmentGradedPass ? "pass" : "fail"} | ${trial.agentDeclaredComplete === null ? "unknown" : trial.agentDeclaredComplete ? "complete" : "incomplete"} | ${trial.metrics.durationMs} ms | ${cell(trial.harnessConfig?.model ?? "unknown")} |`,
		);
	}
	const tasks = new Map<string, EvalTrial[]>();
	for (const trial of report.trials) {
		const trials = tasks.get(trial.taskId) ?? [];
		trials.push(trial);
		tasks.set(trial.taskId, trials);
	}
	if (tasks.size) {
		lines.push(
			"",
			"## Task outcomes",
			"",
			"Rates describe observed trials; tasks with different trial counts have different weight in the overall pass rate. Execution and replay are shown separately.",
			"",
			"| Task | Mode | Passed / trials | Pass rate | Median duration |",
			"|---|---|---:|---:|---:|",
		);
		for (const [taskId, trials] of tasks) {
			for (const mode of ["execution", "replay"] as const) {
				const selected = trials.filter(
					trial => (trial.mode ?? "execution") === mode,
				);
				if (!selected.length) continue;
				const { summary } = buildReport(selected);
				lines.push(
					`| ${cell(taskId)} | ${mode} | ${summary.passed}/${selected.length} | ${(summary.passRate * 100).toFixed(1)}% | ${summary.medianDurationMs} ms |`,
				);
			}
		}
	}
	const failures = report.trials.filter(trial => !trial.environmentGradedPass);
	if (failures.length) {
		lines.push("", "## Failed trials", "");
		for (const trial of failures) {
			const reasons: string[] = [];
			if (trial.metrics.timedOut) reasons.push("agent timed out");
			if (trial.metrics.exitCode !== 0)
				reasons.push(
					`agent exit code: ${trial.metrics.exitCode ?? "unavailable"}`,
				);
			if (trial.metrics.artifactError)
				reasons.push(`artifact capture: ${trial.metrics.artifactError}`);
			for (const grader of trial.graders) {
				if (!grader.passed) reasons.push(`${grader.id}: ${grader.summary}`);
			}
			lines.push(
				`- ${cell(trial.taskId)} / ${cell(trial.trialId)} (${trial.mode ?? "execution"}): ${cell(reasons.join("; ") || "no failure diagnostic recorded")}`,
			);
		}
	}
	return `${lines.join("\n")}\n`;
}
