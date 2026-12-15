/** Offline performance checks; structural limits are deterministic, timings have CI headroom. */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const output = path.resolve(
	process.argv[3] ?? "outputs/performance-report.json",
);
const soak = process.argv[2] === "--soak";
if (process.argv[2] && !["--quick", "--soak"].includes(process.argv[2]))
	throw new Error(
		"Usage: performance-budgets.ts [--quick|--soak] [report.json]",
	);
const checks: Array<{
	name: string;
	actual: number;
	maximum: number;
	passed: boolean;
}> = [];
const check = (name: string, actual: number, maximum: number) => {
	checks.push({
		name,
		actual,
		maximum,
		passed: Number.isFinite(actual) && actual <= maximum,
	});
};
async function run(file: string, args: string[] = []) {
	const child = Bun.spawn([process.execPath, path.join(root, file), ...args], {
		cwd: root,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (code !== 0)
		throw new Error(`Benchmark failed (${code}): ${stderr}\n${stdout}`);
	return stdout;
}
const imports = JSON.parse(
	await run("packages/logician/src/__tests__/benchmark-module-loading.ts"),
);
for (const profile of imports.profiles) {
	const maxModules = profile.entry === "utilities/truncate.ts" ? 3 : 145;
	check(
		`${profile.entry}: workspace modules`,
		profile.staticWorkspaceModules,
		maxModules,
	);
	check(`${profile.entry}: import p95 ms`, profile.importMs.p95, 500);
	check(
		`${profile.entry}: process RSS p95 bytes`,
		profile.processRssBytes.p95,
		256 * 1024 * 1024,
	);
}
interface SoakReport {
	passed: boolean;
	turnLatencyMs: { p95: number };
	eventLoopLagMs: { p95: number };
	stopDurationMs: number;
	samples: Array<{
		heapUsed: number;
		rss: number;
		fileDescriptors: number | null;
	}>;
	quiescence: Array<{ heapUsed: number; rss: number }>;
	finalFileDescriptors: number | null;
}
let soakReport: SoakReport | undefined;
if (soak) {
	const stdout = await run(
		"packages/logician/src/__tests__/benchmark-harness-soak.ts",
		["120", "10", "20", "mixed"],
	);
	const reportPath = stdout.match(/report (.+\/soak-report\.json)/)?.[1];
	if (!reportPath) throw new Error("Soak report path missing");
	const report: SoakReport = await Bun.file(reportPath).json();
	soakReport = report;
	check("soak: failed outcome", Number(!report.passed), 0);
	check("soak: turn p95 ms", report.turnLatencyMs.p95, 2000);
	check("soak: event-loop lag p95 ms", report.eventLoopLagMs.p95, 250);
	check("soak: stop ms", report.stopDurationMs, 5000);
	const first = report.samples[0];
	const final = report.quiescence.at(-1);
	if (!first || !final) throw new Error("Soak resource samples missing");
	check(
		"soak: retained heap growth bytes",
		final.heapUsed - first.heapUsed,
		96 * 1024 * 1024,
	);
	check(
		"soak: retained RSS growth bytes",
		final.rss - first.rss,
		256 * 1024 * 1024,
	);
	if (first.fileDescriptors === null || report.finalFileDescriptors === null)
		throw new Error(
			"File descriptor measurements required for the Linux soak gate",
		);
	check(
		"soak: retained file descriptor growth",
		report.finalFileDescriptors - first.fileDescriptors,
		4,
	);
}
mkdirSync(path.dirname(output), { recursive: true });
writeFileSync(
	output,
	`${JSON.stringify({ runtime: process.versions, mode: soak ? "soak" : "quick", checks, imports, ...(soakReport ? { soak: soakReport } : {}) }, null, 2)}\n`,
);
for (const result of checks)
	console.log(
		`${result.passed ? "PASS" : "FAIL"} ${result.name}: ${result.actual} <= ${result.maximum}`,
	);
console.log(`Report: ${output}`);
if (checks.some(result => !result.passed)) process.exitCode = 1;
