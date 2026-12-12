/** Offline context-search profile; each trial uses a fresh worker and a warmed native backend. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

if (process.argv[2] === "--worker") {
	const cwd = process.argv[3];
	const mode = process.argv[4];
	if (!cwd) throw new Error("Missing fixture directory");
	const { grep } = await import("../tools/search.ts");
	await grep.execute({ pattern: "warm", path: "warm.txt" }, { cwd });
	Bun.gc(true);
	const start = performance.now();
	const result = await grep.execute(
		{
			pattern: "NEEDLE",
			path: mode === "multi" ? "large.txt;other.txt" : "large.txt",
			context: 1,
			limit: 100,
		},
		{ cwd },
	);
	const text = typeof result === "string" ? result : result.content;
	const matches = text
		.split("\n")
		.filter(line => /:\d+: NEEDLE/.test(line)).length;
	if (matches !== 100) throw new Error(`Expected 100 matches, got ${matches}`);
	console.log(
		JSON.stringify({
			ms: performance.now() - start,
			heapUsed: process.memoryUsage().heapUsed,
			rss: process.memoryUsage().rss,
			matches,
			outputBytes: Buffer.byteLength(text),
		}),
	);
} else {
	const cwd = mkdtempSync(path.join(tmpdir(), "logician-grep-benchmark-"));
	try {
		const lines = Array.from({ length: 50000 }, (_, index) =>
			index % 500 === 250 ? "NEEDLE" : `padding ${"x".repeat(56)}`,
		);
		const fixture = `${lines.join("\n")}\n`;
		writeFileSync(path.join(cwd, "large.txt"), fixture);
		writeFileSync(path.join(cwd, "other.txt"), "no matches\n");
		writeFileSync(path.join(cwd, "warm.txt"), "warm\n");
		const profiles = [];
		for (const mode of ["native", "multi"]) {
			const samples: Array<{
				ms: number;
				heapUsed: number;
				rss: number;
				matches: number;
				outputBytes: number;
			}> = [];
			for (let index = 0; index < 7; index++) {
				const child = Bun.spawn(
					[process.execPath, import.meta.path, "--worker", cwd, mode],
					{ stdout: "pipe", stderr: "pipe" },
				);
				const [stdout, stderr, exit] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
					child.exited,
				]);
				if (exit !== 0) throw new Error(`Grep worker failed: ${stderr}`);
				if (index >= 2) samples.push(JSON.parse(stdout));
			}
			const durations = samples.map(sample => sample.ms).sort((a, b) => a - b);
			profiles.push({
				mode,
				medianMs: durations[2],
				minMs: durations[0],
				maxMs: durations.at(-1),
				samples,
			});
		}
		console.log(
			JSON.stringify(
				{
					runtime: process.versions.bun,
					fixtureBytes: Buffer.byteLength(fixture),
					fixtureLines: 50000,
					scope:
						"offline context search; 100 verified matches; warm filesystem and native backend; fresh worker per sample",
					warmups: 2,
					repetitions: 5,
					profiles,
				},
				null,
				2,
			),
		);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}
