// Run with: bun packages/logician/src/tui/__tests__/benchmark-git-status.ts [repository]
// Compare the old blocking footer path with the asynchronous implementation.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { getGitStatus } from "../application/diagnostics/git-status.ts";

const cwd = resolve(process.argv[2] ?? process.cwd());
const repetitions = 15;
async function measure(name: string, read: () => unknown | Promise<unknown>) {
	const delays: number[] = [];
	const durations: number[] = [];
	await read(); // Warm filesystem caches equally for each implementation.
	for (let i = 0; i < repetitions; i++) {
		const start = performance.now();
		const heartbeat = new Promise<number>(resolve =>
			setTimeout(() => resolve(performance.now() - start), 0),
		);
		await read();
		durations.push(performance.now() - start);
		delays.push(await heartbeat);
	}
	const stats = (values: number[]) => {
		values.sort((a, b) => a - b);
		return {
			p50: Number(values[Math.floor(values.length / 2)].toFixed(2)),
			p95: Number(values[Math.ceil(values.length * 0.95) - 1].toFixed(2)),
		};
	};
	return {
		name,
		heartbeatDelayMs: stats(delays),
		totalReadMs: stats(durations),
	};
}
console.log(
	JSON.stringify(
		{
			runtime: `Bun ${Bun.version}`,
			cwd,
			repetitions,
			mode: "source; one warmup; sequential samples",
			results: [
				await measure("previous synchronous footer", () => {
					for (const args of [
						["status", "--porcelain=v2", "--branch"],
						["diff", "--numstat", "HEAD"],
					])
						execFileSync("git", args, { cwd, stdio: "ignore" });
				}),
				await measure("asynchronous footer", () => getGitStatus(cwd)),
			],
		},
		null,
		2,
	),
);
