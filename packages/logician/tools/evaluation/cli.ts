#!/usr/bin/env bun
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { validateCorpus } from "./contracts/schema.ts";
import { prepareTrialWorkspace, runTrial } from "./execution/runner.ts";
import { buildReport, reportMarkdown } from "./reporting/report.ts";

async function main(): Promise<void> {
	const [command, corpusFile, ...rest] = process.argv.slice(2);
	if (!command || !corpusFile || !["run", "validate"].includes(command))
		throw new Error(
			"usage: logician-eval <validate|run> <corpus.json> [--task id] [--trials N] [--workspace fixture-source] [--work-root path] [--output report.json]",
		);
	const file = path.resolve(corpusFile);
	const corpus = validateCorpus(JSON.parse(readFileSync(file, "utf8")));
	const flags = new Map<string, string>();
	for (let index = 0; index < rest.length; index += 2) {
		const flag = rest[index];
		const value = rest[index + 1];
		if (
			!flag ||
			![
				"--workspace",
				"--output",
				"--task",
				"--trials",
				"--work-root",
			].includes(flag)
		)
			throw new Error(`Unknown option: ${flag}`);
		if (!value || value.startsWith("--"))
			throw new Error(`missing value for ${flag}`);
		if (flags.has(flag)) throw new Error(`duplicate option: ${flag}`);
		flags.set(flag, value);
	}
	if (command === "validate") {
		console.log(
			`valid corpus: ${corpus.name} (${corpus.tasks.length} task(s))`,
		);
		return;
	}
	const selected = flags.has("--task")
		? corpus.tasks.filter(task => task.id === flags.get("--task"))
		: corpus.tasks;
	if (!selected.length) throw new Error("no matching tasks");
	const trialCount = Number(flags.get("--trials") ?? 1);
	if (!Number.isSafeInteger(trialCount) || trialCount < 1 || trialCount > 20)
		throw new Error("--trials must be an integer from 1 to 20");
	const workRoot = flags.has("--work-root")
		? path.resolve(flags.get("--work-root") as string)
		: mkdtempSync(path.join(tmpdir(), "logician-eval-"));
	const output = path.resolve(
		flags.get("--output") ?? "outputs/agent-eval-report.json",
	);
	const stem = output.endsWith(".json") ? output.slice(0, -5) : output;
	const artifactDirectory = `${stem}.artifacts`;
	mkdirSync(artifactDirectory, { recursive: true });
	const trials = [];
	for (const task of selected) {
		const resolved = {
			...task,
			fixture: {
				...task.fixture,
				repository: flags.has("--workspace")
					? path.resolve(flags.get("--workspace") as string)
					: path.resolve(path.dirname(file), task.fixture.repository),
			},
		};
		for (let index = 1; index <= trialCount; index++) {
			const workspace = prepareTrialWorkspace(
				resolved,
				workRoot,
				String(index),
			);
			const { agentOutput, ...trial } = await runTrial(resolved, workspace, {
				artifactDirectory,
			});
			trials.push(trial);
		}
	}
	const report = buildReport(trials);
	mkdirSync(path.dirname(output), { recursive: true });
	writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, "utf8");
	writeFileSync(`${stem}.md`, reportMarkdown(report), "utf8");
	console.log(
		`wrote ${output}; pass rate ${(report.summary.passRate * 100).toFixed(1)}%`,
	);
	if (report.summary.failed > 0) process.exitCode = 1;
}

main().catch(error => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
