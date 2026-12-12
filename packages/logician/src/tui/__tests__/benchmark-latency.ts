#!/usr/bin/env tsx
// Fresh-process CLI startup. This measures doctor output, not the first TUI frame.
// Run: bun packages/logician/src/tui/__tests__/benchmark-latency.ts [--binary /path/to/logician]
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../../../..", import.meta.url));
const binaryIndex = process.argv.indexOf("--binary");
const binary = binaryIndex >= 0 ? process.argv[binaryIndex + 1] : undefined;
if (binaryIndex >= 0 && !binary)
	throw new Error("--binary requires an executable path");
const executable = binary ? resolve(binary) : "bun";
const args = binary
	? ["--doctor", "--json"]
	: ["packages/logician/src/cli/index.ts", "--doctor", "--json"];
const samples: number[] = [];
for (let i = 0; i < 8; i++) {
	const start = performance.now();
	const result = spawnSync(executable, args, {
		cwd: repoRoot,
		encoding: "utf8",
		timeout: 30_000,
	});
	if (result.error) throw result.error;
	if (result.signal) throw new Error(`Doctor terminated by ${result.signal}`);
	// Exit 1 is a valid diagnostics result; malformed output is a broken benchmark.
	if (result.status !== 0 && result.status !== 1)
		throw new Error(`Doctor exited ${result.status}`);
	const report = JSON.parse(result.stdout);
	if (!report.installation || !report.workspace)
		throw new Error("Doctor omitted its report");
	if (i > 0) samples.push(performance.now() - start);
}
samples.sort((a, b) => a - b);
console.log(
	JSON.stringify(
		{
			runtime: process.versions.bun
				? `Bun ${process.versions.bun}`
				: process.version,
			executable,
			mode: "fresh child processes; one warmup and seven measured samples; doctor JSON output",
			samplesMs: samples,
			medianMs: samples[3],
			p95Ms: samples[6],
		},
		null,
		2,
	),
);
