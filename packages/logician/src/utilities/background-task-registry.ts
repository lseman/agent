// ── BackgroundTaskRegistry ─────────────────────────────────────────────────────────────
// Manages background asynchronous bash processes, log streams, stdin interaction,
// status inspection, and lifecycle termination.

import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	createWriteStream,
	existsSync,
	mkdirSync,
	type WriteStream,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import {
	type DetachedProcessScope,
	getDetachedProcessScope,
} from "./process-scope.ts";
import {
	backgroundSlotBudget,
	captureBudget,
	MAX_BACKGROUND_TASKS,
	MAX_CAPTURE_FILE_BYTES,
	MAX_COMPLETED_TASKS,
} from "./resource-budget.ts";
import { killProcessTree, untrackDetachedChildPid } from "./shell.ts";
import {
	MAX_PENDING_CAPTURE_BYTES,
	OutputAccumulator,
	truncateTail,
} from "./truncate.ts";

export type TaskStatus =
	| "running"
	| "completed"
	| "failed"
	| "timed_out"
	| "killed"
	| "aborted";

export interface BackgroundTaskSummary {
	id: string;
	command: string;
	cwd: string;
	pid: number | undefined;
	startTime: number;
	endTime?: number;
	durationMs: number;
	status: TaskStatus;
	exitCode: number | null;
	signal: string | null;
	logFilePath: string;
	[key: string]: unknown;
}

export interface BackgroundTaskStatusDetails extends BackgroundTaskSummary {
	recentOutput: string;
	totalLines: number;
	totalBytes: number;
	[key: string]: unknown;
}

export interface TaskEntry {
	id: string;
	command: string;
	cwd: string;
	pid: number | undefined;
	child: ChildProcess;
	startTime: number;
	endTime?: number;
	status: TaskStatus;
	exitCode: number | null;
	signal: string | null;
	logFilePath: string;
	output: OutputAccumulator;
	logStream?: WriteStream;
	outputError?: string;
	retentionSettled?: boolean;
	closePromise?: Promise<void>;
}

export class BackgroundTaskRegistry {
	private tasks = new Map<string, TaskEntry>();
	private taskCounter = 0;
	private baseLogDir: string;
	private logDirectoryInitialized = false;
	private readonly reservations = new Set<symbol>();
	private evictedTasks = 0;

	constructor(
		customLogDir?: string,
		private readonly limits = {
			maxRunning: MAX_BACKGROUND_TASKS,
			maxCompleted: MAX_COMPLETED_TASKS,
		},
	) {
		if (
			!Object.values(limits).every(
				value => Number.isSafeInteger(value) && value > 0,
			)
		)
			throw new Error("Invalid background task limits");
		this.baseLogDir =
			customLogDir ??
			join(tmpdir(), `logician-tasks-${randomBytes(8).toString("hex")}`);
	}

	private initializeLogDirectory(): void {
		if (this.logDirectoryInitialized) return;
		if (!existsSync(this.baseLogDir)) {
			try {
				mkdirSync(this.baseLogDir, { recursive: true, mode: 0o700 });
			} catch {
				// Fallback to tmpdir directly
				this.baseLogDir = tmpdir();
			}
		}
		this.logDirectoryInitialized = true;
	}

	createTaskId(): string {
		this.taskCounter += 1;
		return `task-${this.taskCounter}`;
	}

	reserveSlot(): symbol {
		const running = [...this.tasks.values()].filter(
			task =>
				!task.retentionSettled ||
				task.status === "running" ||
				(task.child.exitCode === null && task.child.signalCode === null),
		).length;
		if (running + this.reservations.size >= this.limits.maxRunning)
			throw new Error(
				`Background task limit reached (${this.limits.maxRunning}); finish or kill a task first`,
			);
		const token = Symbol();
		try {
			backgroundSlotBudget.reserve(0, 1);
		} catch {
			throw new Error("Process background task limit reached (64)");
		}
		this.reservations.add(token);
		return token;
	}

	releaseSlot(token: symbol): void {
		if (this.reservations.delete(token)) backgroundSlotBudget.release(0, 1);
	}

	getLogPathForTask(taskId: string): string {
		this.initializeLogDirectory();
		return join(this.baseLogDir, `${taskId}.log`);
	}

	registerTask(options: {
		id?: string;
		command: string;
		cwd: string;
		child: ChildProcess;
		output?: OutputAccumulator;
		logFilePath?: string;
		startTime?: number;
		reservation?: symbol;
	}): TaskEntry {
		const reservation = options.reservation ?? this.reserveSlot();
		if (!this.reservations.has(reservation))
			throw new Error("Invalid background task reservation");
		const id = options.id ?? this.createTaskId();
		if (this.tasks.has(id) || id.length > 128) {
			this.releaseSlot(reservation);
			throw new Error("Background task ID is too long or already registered");
		}
		this.initializeLogDirectory();
		const logFilePath = options.logFilePath ?? this.getLogPathForTask(id);
		const output =
			options.output ?? new OutputAccumulator({ tempFilePrefix: `task-${id}` });
		output.setSourceStreams(options.child.stdout, options.child.stderr);

		let logStream: WriteStream | undefined;
		let logBytes = 0;
		let logError: string | undefined;
		try {
			captureBudget.reserve(0, 1);
			logStream = createWriteStream(logFilePath, { flags: "a" });
			logStream.on("error", error => {
				entry.outputError = error.message;
				if (entry.status === "completed") entry.status = "failed";
			});
		} catch (error) {
			logError = String(error);
		}

		const entry: TaskEntry = {
			id,
			command:
				options.command.length > 4096
					? `${options.command.slice(0, 4096)} [truncated]`
					: options.command,
			cwd: options.cwd,
			pid: options.child.pid,
			child: options.child,
			startTime: options.startTime ?? Date.now(),
			status: "running",
			exitCode: null,
			signal: null,
			logFilePath,
			output,
			logStream,
			outputError: logError,
		};

		this.tasks.set(id, entry);
		this.reservations.delete(reservation);
		let slotReleased = false;
		const releaseActiveSlot = () => {
			if (!slotReleased) {
				slotReleased = true;
				backgroundSlotBudget.release(0, 1);
			}
		};

		// Keep previews in the bounded accumulator; never reload the full log.
		const handleData = (data: Buffer | string) => {
			const buf = typeof data === "string" ? Buffer.from(data) : data;

			try {
				entry.output.append(buf);
			} catch {
				// Ignore if output accumulator finished
			}

			if (
				entry.logStream &&
				!entry.logStream.destroyed &&
				entry.logStream.writable
			) {
				try {
					if (buf.length > MAX_CAPTURE_FILE_BYTES - logBytes)
						throw new Error(
							"Background log file quota exceeded; log is incomplete",
						);
					if (
						entry.logStream.writableLength + buf.length >
						MAX_PENDING_CAPTURE_BYTES
					) {
						entry.outputError =
							"Background log capture queue exceeded its limit; log is incomplete";
						entry.logStream.destroy();
						return;
					}
					captureBudget.reserve(buf.length);
					logBytes += buf.length;
					if (!entry.logStream.write(buf))
						entry.output.pauseSourcesUntilDrain(entry.logStream);
				} catch (error) {
					entry.outputError = String(error);
					entry.logStream.destroy();
				}
			}
		};

		options.child.stdout?.on("data", handleData);
		options.child.stderr?.on("data", handleData);

		options.child.on("close", (code, signal) => {
			entry.endTime = Date.now();
			entry.exitCode = code;
			entry.signal = signal;
			if (entry.status === "running") {
				entry.status =
					code === 0 && !entry.outputError ? "completed" : "failed";
			}
			if (entry.pid) {
				untrackDetachedChildPid(entry.pid);
			}
			if (entry.logStream) {
				entry.logStream.end();
			}
			void this.closeOutput(entry).finally(releaseActiveSlot);
		});

		options.child.on("error", () => {
			entry.endTime = Date.now();
			entry.status = "failed";
			if (entry.pid) {
				untrackDetachedChildPid(entry.pid);
			}
			if (entry.logStream) {
				entry.logStream.end();
			}
			void this.closeOutput(entry).finally(releaseActiveSlot);
		});

		return entry;
	}

	getTask(id: string): TaskEntry | undefined {
		return this.tasks.get(id);
	}

	listTasks(): BackgroundTaskSummary[] {
		const now = Date.now();
		return Array.from(this.tasks.values()).map(entry => {
			const durationMs = (entry.endTime ?? now) - entry.startTime;
			return {
				id: entry.id,
				command: entry.command,
				cwd: entry.cwd,
				pid: entry.pid,
				startTime: entry.startTime,
				endTime: entry.endTime,
				durationMs,
				status: entry.status,
				exitCode: entry.exitCode,
				signal: entry.signal,
				logFilePath: entry.logFilePath,
			};
		});
	}

	getResourceUsage() {
		return {
			retainedTasks: this.tasks.size,
			pendingLaunches: this.reservations.size,
			evictedCompletedTasks: this.evictedTasks,
			...this.limits,
			processTaskSlots: backgroundSlotBudget.usage,
			captureStorage: captureBudget.usage,
		};
	}

	getTaskStatus(id: string, maxLines = 50): BackgroundTaskStatusDetails | null {
		const entry = this.tasks.get(id);
		if (!entry) return null;

		const now = Date.now();
		const durationMs = (entry.endTime ?? now) - entry.startTime;

		const snap = entry.output.snapshot();
		const lineLimit = Number.isFinite(maxLines)
			? Math.min(2000, Math.max(1, Math.floor(maxLines)))
			: 50;
		const recentOutput = truncateTail(snap.content, {
			maxLines: lineLimit,
		}).content;
		const { totalLines, totalBytes } = snap.truncation;

		return {
			id: entry.id,
			command: entry.command,
			cwd: entry.cwd,
			pid: entry.pid,
			startTime: entry.startTime,
			endTime: entry.endTime,
			durationMs,
			status: entry.status,
			exitCode: entry.exitCode,
			signal: entry.signal,
			logFilePath: entry.logFilePath,
			recentOutput,
			totalLines,
			totalBytes,
			outputError: entry.outputError,
			truncated: snap.truncation.truncated || totalLines > lineLimit,
		};
	}

	sendInput(id: string, input: string): { success: boolean; message: string } {
		const entry = this.tasks.get(id);
		if (!entry) {
			return { success: false, message: `Task "${id}" not found.` };
		}
		if (entry.status !== "running") {
			return {
				success: false,
				message: `Task "${id}" is not running (status: ${entry.status}).`,
			};
		}
		if (!entry.child.stdin || entry.child.stdin.destroyed) {
			return {
				success: false,
				message: `Task "${id}" stdin is not available.`,
			};
		}

		const data = input.endsWith("\n") ? input : `${input}\n`;
		if (
			entry.child.stdin.writableLength + Buffer.byteLength(data) >
			MAX_PENDING_CAPTURE_BYTES
		)
			return {
				success: false,
				message:
					"Task stdin queue limit reached (1 MiB); wait for input to drain",
			};
		entry.child.stdin.write(data);
		return {
			success: true,
			message: `Sent ${Buffer.byteLength(data, "utf8")} bytes to task "${id}".`,
		};
	}

	killTask(id: string): { success: boolean; message: string } {
		const entry = this.tasks.get(id);
		if (!entry) {
			return { success: false, message: `Task "${id}" not found.` };
		}
		if (entry.status !== "running") {
			return {
				success: false,
				message: `Task "${id}" is already finished (status: ${entry.status}).`,
			};
		}

		this.terminate(entry);

		return {
			success: true,
			message: `Task "${id}" (PID: ${entry.pid ?? "unknown"}) terminated.`,
		};
	}

	cleanupAll(): void {
		for (const entry of this.tasks.values()) {
			if (entry.status === "running") this.terminate(entry);
		}
	}

	/** Kill a running task's process tree and close out its output/log. */
	private terminate(entry: TaskEntry): void {
		entry.status = "killed";
		entry.endTime = Date.now();

		if (entry.pid) {
			killProcessTree(entry.pid);
			untrackDetachedChildPid(entry.pid);
		} else {
			entry.child.kill("SIGKILL");
		}

		if (entry.logStream) {
			entry.logStream.end();
		}
		void this.closeOutput(entry);
	}

	private closeOutput(entry: TaskEntry): Promise<void> {
		if (entry.closePromise) return entry.closePromise;
		entry.output.finish();
		entry.closePromise = (async () => {
			const results = await Promise.allSettled([
				entry.output.closeTempFile(),
				entry.logStream
					? finished(entry.logStream, { cleanup: true })
					: Promise.resolve(),
			]);
			for (const result of results)
				if (result.status === "rejected")
					entry.outputError = String(result.reason);
			if (entry.outputError && entry.status === "completed")
				entry.status = "failed";
			entry.retentionSettled = true;
			this.pruneCompleted();
		})();
		return entry.closePromise;
	}

	private pruneCompleted(): void {
		const completed = [...this.tasks.values()].filter(
			task =>
				task.retentionSettled &&
				task.status !== "running" &&
				(task.child.exitCode !== null || task.child.signalCode !== null),
		);
		for (const entry of completed.slice(
			0,
			Math.max(0, completed.length - this.limits.maxCompleted),
		)) {
			this.tasks.delete(entry.id);
			this.evictedTasks++;
		}
	}
}

/** Global default BackgroundTaskRegistry instance. */
export const defaultTaskManager = new BackgroundTaskRegistry();
const scopedTasks = new WeakMap<DetachedProcessScope, BackgroundTaskRegistry>();
export function getBackgroundTaskRegistry(): BackgroundTaskRegistry {
	const scope = getDetachedProcessScope();
	if (!scope) return defaultTaskManager;
	let registry = scopedTasks.get(scope);
	if (!registry) {
		registry = new BackgroundTaskRegistry();
		scopedTasks.set(scope, registry);
	}
	return registry;
}
