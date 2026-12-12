/** Fresh-process module imports with a warm filesystem cache; no inference or MCP. */
import path from "node:path";
import { staticWorkspaceImports } from "./support/module-graph.ts";

const marker = "LOGICIAN_IMPORT_PROFILE ";
if (process.argv[2] === "--worker") {
	const entry = process.argv[3];
	if (!entry) throw new Error("Missing module entry");
	const start = performance.now();
	await import(entry);
	const ms = performance.now() - start;
	console.log(
		`${marker}${JSON.stringify({ ms, rss: process.memoryUsage().rss, heap: process.memoryUsage().heapUsed })}`,
	);
} else {
	const packagesRoot = path.resolve(import.meta.dir, "../../..");
	const entries = ["utilities/truncate.ts", "tools/default-tools.ts"];
	const profiles = [];
	for (const relative of entries) {
		const entry = path.resolve(import.meta.dir, "..", relative);
		const files = staticWorkspaceImports(entry, packagesRoot);
		const samples: Array<{ ms: number; rss: number; heap: number }> = [];
		for (let index = 0; index < 17; index++) {
			const child = Bun.spawn(
				[process.execPath, import.meta.path, "--worker", entry],
				{ stdout: "pipe", stderr: "pipe" },
			);
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			if (exitCode !== 0)
				throw new Error(`Import worker failed (${exitCode}): ${stderr}`);
			const receipt = stdout
				.split("\n")
				.findLast(line => line.startsWith(marker));
			if (!receipt) throw new Error(`No import receipt for ${relative}`);
			if (index >= 2) samples.push(JSON.parse(receipt.slice(marker.length)));
		}
		const percentile = (field: "ms" | "rss" | "heap", p: number) => {
			const sorted = samples.map(sample => sample[field]).sort((a, b) => a - b);
			return Number(
				(sorted[Math.floor((sorted.length - 1) * p)] ?? 0).toFixed(3),
			);
		};
		profiles.push({
			entry: relative,
			staticWorkspaceModules: files.length,
			importMs: { p50: percentile("ms", 0.5), p95: percentile("ms", 0.95) },
			processRssBytes: {
				p50: percentile("rss", 0.5),
				p95: percentile("rss", 0.95),
			},
			samples,
			workspaceFiles: files.map(file => path.relative(packagesRoot, file)),
		});
	}
	console.log(
		JSON.stringify(
			{
				scope:
					"fresh-process entry import; warm filesystem cache; excludes runtime initialization and inference",
				runtime: process.versions.bun,
				warmups: 2,
				repetitions: 15,
				profiles,
			},
			null,
			2,
		),
	);
}
