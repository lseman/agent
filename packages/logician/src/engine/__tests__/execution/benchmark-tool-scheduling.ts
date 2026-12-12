// Run: bun packages/logician/src/engine/__tests__/execution/benchmark-tool-scheduling.ts
// Synthetic tool burst: synchronous setup followed by asynchronous I/O.
import { executeToolBatch } from "../../execution/tools/batch.ts";
import { ToolRegistry } from "../../tools/registry.ts";

const toolCount = 64;
const repetitions = 9;
const setupMs = 0.75;
const ioMs = 5;
async function sample(maxParallelTools: number) {
	let active = 0;
	let peak = 0;
	const registry = new ToolRegistry({ cache: null });
	registry.register({
		name: "work",
		description: "synthetic work",
		parameters: {},
		execute: async () => {
			active++;
			peak = Math.max(active, peak);
			const started = performance.now();
			while (performance.now() - started < setupMs) {
				/* Simulate CPU work before I/O. */
			}
			await new Promise(resolve => setTimeout(resolve, ioMs));
			active--;
			return "done";
		},
	});
	const start = performance.now();
	const heartbeat = new Promise<number>(resolve =>
		setTimeout(() => resolve(performance.now() - start), 0),
	);
	await executeToolBatch({
		registry,
		toolCalls: Array.from({ length: toolCount }, (_, index) => ({
			id: String(index),
			name: "work",
			arguments: "{}",
		})),
		rawStopReason: "stop",
		iteration: 1,
		toolExecution: "parallel",
		maxParallelTools,
		emit: () => {},
	});
	return {
		duration: performance.now() - start,
		heartbeat: await heartbeat,
		peak,
	};
}
function stats(values: number[]) {
	values.sort((a, b) => a - b);
	const median = values[4];
	const p95 = values[8];
	if (median === undefined || p95 === undefined)
		throw new Error("Missing benchmark samples");
	return { p50: Number(median.toFixed(2)), p95: Number(p95.toFixed(2)) };
}
const results = [];
for (const limit of [toolCount, 8]) {
	await sample(limit);
	const samples = [];
	for (let repetition = 0; repetition < repetitions; repetition++)
		samples.push(await sample(limit));
	results.push({
		maxParallelTools: limit,
		peakConcurrency: Math.max(...samples.map(s => s.peak)),
		heartbeatDelayMs: stats(samples.map(s => s.heartbeat)),
		batchDurationMs: stats(samples.map(s => s.duration)),
	});
}
console.log(
	JSON.stringify(
		{
			runtime: `Bun ${Bun.version}`,
			mode: "source; one warmup; nine measured batches; timer heartbeat; synthetic cooperative tools",
			toolCount,
			setupMs,
			ioMs,
			results,
		},
		null,
		2,
	),
);
