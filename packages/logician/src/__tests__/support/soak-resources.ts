import assert from "node:assert/strict";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { AgentRuntime } from "../../application/agent-runtime.ts";
import { createSessionArtifactManager } from "../../resources/artifact-manager.ts";
import { createBashTool } from "../../tools/bash.ts";
import { getBackgroundTaskRegistry } from "../../utilities/background-task-registry.ts";
import { captureBudget } from "../../utilities/resource-budget.ts";
import { getPersistentTerminalManager } from "../../utilities/terminal-pool.ts";

export async function until(
	check: () => boolean | Promise<boolean>,
	label: string,
	timeoutMs = 5000,
) {
	const deadline = performance.now() + timeoutMs;
	while (!(await check())) {
		if (performance.now() > deadline) throw new Error(`Timed out: ${label}`);
		await Bun.sleep(5);
	}
}

export async function diskUsage(
	directory: string,
): Promise<{ bytes: number; files: number }> {
	let bytes = 0;
	let files = 0;
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const location = path.join(directory, entry.name);
		if (entry.isDirectory()) {
			const nested = await diskUsage(location);
			bytes += nested.bytes;
			files += nested.files;
		} else if (entry.isFile()) {
			bytes += (await stat(location)).size;
			files++;
		}
	}
	return { bytes, files };
}

export function latencySummary(values: number[]) {
	const sorted = [...values].sort((a, b) => a - b);
	const percentile = (p: number) =>
		sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? null;
	return {
		count: values.length,
		p50: percentile(0.5),
		p95: percentile(0.95),
		max: sorted.at(-1) ?? null,
	};
}

/** Called from a real runtime tool, preserving its process-scope ownership. */
export class SoakResources {
	private registry: ReturnType<typeof getBackgroundTaskRegistry> | undefined;
	private pool: ReturnType<typeof getPersistentTerminalManager> | undefined;
	readonly foregroundMs: number[] = [];
	readonly backgroundMs: number[] = [];
	readonly persistentMs: number[] = [];
	readonly cancellationMs: number[] = [];
	foregroundBytes = 0;
	persistentBytes = 0;
	backgroundTasks = 0;
	maxRetainedTasks = 0;
	completedEvictions = 0;
	private previousEvictions = 0;

	private readonly bash: ReturnType<typeof createBashTool>;
	constructor(private readonly directory: string) {
		this.bash = createBashTool(
			createSessionArtifactManager({
				cwd: directory,
				sessionId: "soak-resources",
			}),
		);
	}

	async exercise(step: number) {
		if (step % 10 === 1) {
			const start = performance.now();
			const result = await this.bash.execute(
				{ command: "head -c 2097152 /dev/zero" },
				{ cwd: this.directory },
			);
			assert.notEqual(typeof result, "string");
			if (typeof result === "string") throw new Error(result);
			assert.equal(result.isError, false);
			assert.ok(Buffer.byteLength(result.content) < 52 * 1024);
			const capture = result.details?.fullOutputPath;
			assert.equal(typeof capture, "string");
			assert.equal((await stat(String(capture))).size, 2097152);
			assert.ok(result.details?.artifactId);
			this.foregroundBytes += 2097152;
			this.foregroundMs.push(performance.now() - start);
		}
		if (step % 3 === 0) {
			const start = performance.now();
			const registry = getBackgroundTaskRegistry();
			if (registry !== this.registry) this.previousEvictions = 0;
			this.registry = registry;
			const result = await this.bash.execute(
				{
					command: `sleep 0.03; printf resource-step-${step}`,
					waitMsBeforeAsync: 1,
				},
				{ cwd: this.directory },
			);
			if (typeof result === "string") throw new Error(result);
			const id = result.details?.taskId;
			assert.equal(typeof id, "string");
			const entry = registry.getTask(String(id));
			assert.ok(entry);
			await until(() => entry.closePromise !== undefined, "background close");
			await entry.closePromise;
			assert.equal(entry.status, "completed");
			assert.equal(entry.outputError, undefined);
			assert.equal(entry.output.snapshot().content, `resource-step-${step}`);
			const usage = registry.getResourceUsage();
			assert.ok(usage.retainedTasks <= usage.maxCompleted);
			this.maxRetainedTasks = Math.max(
				this.maxRetainedTasks,
				usage.retainedTasks,
			);
			this.completedEvictions +=
				usage.evictedCompletedTasks - this.previousEvictions;
			this.previousEvictions = usage.evictedCompletedTasks;
			this.backgroundTasks++;
			this.backgroundMs.push(performance.now() - start);
		}
		if (step % 8 === 0) {
			const start = performance.now();
			this.pool = getPersistentTerminalManager();
			const result = await this.pool.execute(
				"resource-soak",
				`head -c 1048576 /dev/zero; printf tail-${step}`,
				{ cwd: this.directory, timeout: 5 },
			);
			assert.equal(result.status, "completed");
			assert.ok(result.content.includes(`tail-${step}`));
			assert.ok(result.content.length < 52 * 1024);
			assert.equal(
				(await stat(String(result.details?.fullOutputPath))).size,
				1048576 + `tail-${step}`.length,
			);
			this.persistentBytes += 1048576 + `tail-${step}`.length;
			this.persistentMs.push(performance.now() - start);
		}
	}

	async cancelProcess(runtime: AgentRuntime, step: number) {
		const gate = path.join(this.directory, `cancel-${step}`);
		const execution = runtime.executeBashCommand(
			`printf started > cancel-${step}; sleep 60`,
		);
		// Attach a rejection observer immediately, then always settle the work.
		void execution.catch(() => {});
		try {
			await until(
				async () => !!(await stat(gate).catch(() => null)),
				"direct process start",
			);
			const start = performance.now();
			await runtime.cancel();
			const outcome = await execution;
			assert.equal(outcome.exitCode, 130);
			assert.equal(runtime.isActive(), false);
			this.cancellationMs.push(performance.now() - start);
		} finally {
			await runtime.cancel();
			await execution;
		}
	}

	snapshot() {
		return {
			captureStorage: captureBudget.usage,
			taskResources: this.registry?.getResourceUsage() ?? null,
		};
	}

	async close() {
		this.registry?.cleanupAll();
		await this.pool?.closeAll();
	}

	report() {
		return {
			foregroundBytes: this.foregroundBytes,
			persistentBytes: this.persistentBytes,
			backgroundTasks: this.backgroundTasks,
			maxRetainedTasks: this.maxRetainedTasks,
			completedEvictions: this.completedEvictions,
			foregroundMs: latencySummary(this.foregroundMs),
			backgroundMs: latencySummary(this.backgroundMs),
			persistentMs: latencySummary(this.persistentMs),
			cancellationMs: latencySummary(this.cancellationMs),
			final: this.snapshot(),
		};
	}
}
