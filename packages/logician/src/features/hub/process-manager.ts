// ── Hub Process Manager ──────────────────────────────────────────────────────
// Named process lifecycle management: start, ps, logs, stop, restart, send, wait.
// Supports readiness detection, bounded log cursors, and process-group signals.

import {
	type ChildProcess,
	type SpawnOptions,
	spawn,
} from "node:child_process";
import {
	createWriteStream,
	existsSync,
	mkdirSync,
	type WriteStream,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { createInterface } from "node:readline";
import {
	killProcessTree,
	signalProcessTree,
	trackDetachedChildPid,
	untrackDetachedChildPid,
} from "../../utilities/shell.ts";
import { type HubProcessSpec, validateHubProcessSpec } from "./process-spec.ts";

export type { HubProcessSpec } from "./process-spec.ts";

import { ProcessLog } from "./process-log.ts";
import { waitForProcessReadiness } from "./process-readiness.ts";

// ── Config ───────────────────────────────────────────────────────────────────

export interface HubConfig {
	/** Default timeout for process operations in ms (default: 30000). */
	defaultTimeoutMs?: number;
	/** Readiness detection timeout in ms (default: 60000). */
	readinessTimeoutMs?: number;
	/** Base directory for hub state (default: <temp>/logician-hub). Created on first launch. */
	stateDir?: string;
}

// ── Types ────────────────────────────────────────────────────────────────────

type ProcessStatus =
	| "starting"
	| "ready"
	| "running"
	| "exited"
	| "killed"
	| "failed";

export interface HubProcessState {
	name: string;
	spec: HubProcessSpec;
	pid?: number;
	status: ProcessStatus;
	startTime?: number;
	exitCode?: number | null;
	signal?: string | null;
	logCursor?: number;
	restartCount: number;
	lastOutput?: string;
}

export interface HubLogResult {
	lines: string[];
	cursor: number;
	totalLines: number;
	following: boolean;
	droppedLines: number;
	truncated: boolean;
	partial: boolean;
	logPath: string;
	logError?: string;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const DEFAULT_STATE_DIR = join(tmpdir(), "logician-hub");

// ── Process Entry ────────────────────────────────────────────────────────────

interface ProcessEntry {
	name: string;
	spec: HubProcessSpec;
	child: ChildProcess | null;
	status: ProcessStatus;
	startTime: number;
	exitCode: number | null;
	signal: string | null;
	logStream: WriteStream | null;
	logFilePath: string;
	output: ProcessLog;
	logError?: string;
	lastCursor: number;
	restartCount: number;
	rl: ReturnType<typeof createInterface> | null;
}

// ── Hub Process Manager ──────────────────────────────────────────────────────

export class HubProcessManager {
	private processes = new Map<string, ProcessEntry>();
	private baseDir: string;
	private stateInitialized = false;
	private closing?: Promise<void>;

	constructor(config: HubConfig = {}) {
		this.baseDir = config.stateDir ?? DEFAULT_STATE_DIR;
	}

	private initializeStateDirectory(): void {
		if (this.stateInitialized) return;
		if (!existsSync(this.baseDir)) {
			try {
				mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
			} catch {
				this.baseDir = tmpdir();
			}
		}
		this.stateInitialized = true;
	}

	private getLogPath(name: string): string {
		return join(this.baseDir, "logs", `${name}.log`);
	}

	private getStatePath(name: string): string {
		return join(this.baseDir, `${name}.json`);
	}

	/**
	 * Start a named process with readiness detection.
	 */
	async start(
		spec: HubProcessSpec,
		options: { signal?: AbortSignal } = {},
	): Promise<HubProcessState> {
		options.signal?.throwIfAborted();
		if (this.closing)
			throw new Error("Process manager has stopped accepting launches");
		validateHubProcessSpec(spec);
		const name = spec.name;
		const readyPattern = spec.ready?.log
			? new RegExp(spec.ready.log, "u")
			: undefined;

		// If already running, stop first
		const existing = this.processes.get(name);
		if (
			existing &&
			(existing.status === "running" ||
				existing.status === "starting" ||
				existing.status === "ready")
		) {
			await this.stop(name);
		}

		options.signal?.throwIfAborted();
		if (this.closing)
			throw new Error("Process manager has stopped accepting launches");
		this.initializeStateDirectory();
		const logPath = this.getLogPath(name);
		const logDir = join(logPath, "..");
		if (!existsSync(logDir)) {
			mkdirSync(logDir, { recursive: true });
		}

		const logStream = createWriteStream(logPath, { flags: "a" });

		const stdioOpts: ("pipe" | "ignore")[] = ["pipe", "pipe", "pipe"];

		const spawnOpts: SpawnOptions = {
			cwd: spec.cwd ?? process.cwd(),
			env: { ...process.env, ...spec.env },
			stdio: stdioOpts,
			detached: process.platform !== "win32" || (spec.detached ?? false),
		};

		const child = spawn(spec.application, spec.args ?? [], spawnOpts);

		if (!spec.detached && child.pid) trackDetachedChildPid(child.pid);

		const entry: ProcessEntry = {
			name,
			spec,
			child,
			status: "starting",
			startTime: Date.now(),
			exitCode: null,
			signal: null,
			logStream,
			logFilePath: logPath,
			output: new ProcessLog(),
			lastCursor: 0,
			restartCount: 0,
			rl: null,
		};

		this.processes.set(name, entry);
		child.once("error", () => {
			entry.status = "failed";
			this.saveState(name);
		});
		child.once("close", (code, signal) => {
			if (child.pid) untrackDetachedChildPid(child.pid);
			entry.output.finish();
			entry.exitCode = code;
			entry.signal = signal;
			if (entry.status !== "failed" && entry.status !== "killed")
				entry.status = "exited";
			entry.logStream?.end();
			entry.child = null;
			if (this.processes.get(name) === entry) this.saveState(name);
		});

		// Bound disk-write queues by pausing both output streams under backpressure.
		const resumeOutput = () => {
			child.stdout?.resume();
			child.stderr?.resume();
		};
		logStream.on("drain", resumeOutput);
		logStream.on("error", error => {
			entry.logError = error.message;
			resumeOutput();
		});
		const handleOutput = (data: Buffer | string, stream: 0 | 1) => {
			entry.output.append(data, stream);
			if (!entry.logError && !logStream.write(data)) {
				child.stdout?.pause();
				child.stderr?.pause();
			}
		};
		child.stdout?.on("data", data => handleOutput(data, 0));
		child.stderr?.on("data", data => handleOutput(data, 1));

		// Wait for readiness
		const readySpec = spec.ready;
		if (readySpec) {
			const readyTimeout = (readySpec.timeout ?? 30) * 1000;
			const readyResult = await waitForProcessReadiness(child, {
				pattern: readyPattern,
				port: readySpec.port,
				host: readySpec.host,
				timeoutMs: readyTimeout,
				signal: options.signal,
			});

			if (!readyResult) {
				entry.status = "failed";
				if (child.exitCode === null && child.signalCode === null)
					entry.signal = "TIMEOUT";
				if (
					entry.child &&
					child.exitCode === null &&
					child.signalCode === null
				) {
					await new Promise<void>(resolve => {
						child.once("close", () => resolve());
						if (child.pid) killProcessTree(child.pid);
						else child.kill("SIGKILL");
					});
				}
				this.saveState(name);
				options.signal?.throwIfAborted();
				return this.getState(name);
			}

			if (entry.child) entry.status = "ready";
		} else {
			entry.status = "running";
		}

		this.saveState(name);
		return this.getState(name);
	}

	/**
	 * List all managed processes.
	 */
	ps(): HubProcessState[] {
		return Array.from(this.processes.values()).map(entry =>
			this.entryToState(entry),
		);
	}

	/**
	 * Get state for a named process.
	 */
	describe(name: string): HubProcessState | null {
		const entry = this.processes.get(name);
		if (!entry) return null;
		return this.entryToState(entry);
	}

	/**
	 * Read logs with cursor support.
	 */
	logs(
		name: string,
		options: { cursor?: number; lines?: number; follow?: boolean } = {},
	): HubLogResult | null {
		const entry = this.processes.get(name);
		if (!entry) return null;

		const result = entry.output.read(
			options.cursor ?? entry.lastCursor,
			options.lines ?? 100,
		);
		if (!options.follow) entry.lastCursor = result.cursor;
		return {
			...result,
			following: !!options.follow,
			logPath: entry.logFilePath,
			...(entry.logError ? { logError: entry.logError } : {}),
		};
	}

	/**
	 * Send input to a process stdin.
	 */
	send(
		name: string,
		input: string,
		options: { keys?: string[]; enter?: boolean; signal?: string } = {},
	): { success: boolean; message: string } {
		const entry = this.processes.get(name);
		if (!entry) {
			return { success: false, message: `Process "${name}" not found.` };
		}

		if (
			entry.status !== "running" &&
			entry.status !== "starting" &&
			entry.status !== "ready"
		) {
			return {
				success: false,
				message: `Process "${name}" is not running (status: ${entry.status}).`,
			};
		}

		if (!entry.child?.stdin || entry.child.stdin.destroyed) {
			return {
				success: false,
				message: `Process "${name}" stdin is not available.`,
			};
		}

		// Handle keys (special terminal keys)
		if (options.keys) {
			for (const key of options.keys) {
				const keyMap: Record<string, string> = {
					ENTER: "\r",
					TAB: "\t",
					ESCAPE: "\x1b",
					CTRL_C: "\x03",
					CTRL_D: "\x04",
					UP: "\x1b[A",
					DOWN: "\x1b[B",
					LEFT: "\x1b[D",
					RIGHT: "\x1b[C",
				};
				entry.child.stdin.write(keyMap[key] ?? key);
			}
			return { success: true, message: `Sent keys to process "${name}".` };
		}

		// Handle signals (kill signals)
		if (options.signal) {
			return this._sendSignal(name, options.signal);
		}

		// Normal text input
		const data = input.endsWith("\n") ? input : `${input}\n`;
		entry.child.stdin.write(data);
		return {
			success: true,
			message: `Sent ${Buffer.byteLength(data, "utf8")} bytes to process "${name}".`,
		};
	}

	private _sendSignal(
		name: string,
		signal: string,
	): { success: boolean; message: string } {
		const entry = this.processes.get(name);
		if (!entry) {
			return { success: false, message: `Process "${name}" not found.` };
		}

		const signalMap: Record<string, NodeJS.Signals> = {
			SIGINT: "SIGINT",
			SIGTERM: "SIGTERM",
			SIGHUP: "SIGHUP",
			SIGQUIT: "SIGQUIT",
			SIGKILL: "SIGKILL",
		};

		const nodeSignal = signalMap[signal];
		if (!nodeSignal) {
			return {
				success: false,
				message: `Unknown signal "${signal}". Supported: ${Object.keys(signalMap).join(", ")}.`,
			};
		}

		if (!entry.child) {
			return {
				success: false,
				message: `Process "${name}" has no running child.`,
			};
		}

		const sent = entry.child.pid
			? signalProcessTree(entry.child.pid, nodeSignal)
			: false;
		return {
			success: sent,
			message: sent
				? `Sent ${signal} to process "${name}".`
				: `Process "${name}" could not be signalled.`,
		};
	}

	/**
	 * Graceful stop: SIGTERM first, then SIGKILL after timeout.
	 */
	async stop(name: string): Promise<{ success: boolean; message: string }> {
		const entry = this.processes.get(name);
		if (!entry) {
			return { success: false, message: `Process "${name}" not found.` };
		}

		if (
			entry.status === "exited" ||
			entry.status === "killed" ||
			entry.status === "failed"
		) {
			return {
				success: false,
				message: `Process "${name}" is already ${entry.status}.`,
			};
		}

		if (!entry.child) {
			entry.status = "killed";
			this.saveState(name);
			return {
				success: true,
				message: `Process "${name}" has no child to stop.`,
			};
		}

		const child = entry.child;
		entry.status = "killed";
		await new Promise<void>(resolve => {
			const killTree = () => {
				if (child.pid) killProcessTree(child.pid);
				else child.kill("SIGKILL");
			};
			const finish = () => {
				clearTimeout(timer);
				child.off("exit", killTree);
				resolve();
			};
			// Keep the deadline until pipe closure, not just leader exit. A
			// descendant can ignore TERM and keep inherited output pipes open.
			const timer = setTimeout(killTree, 5000);
			child.once("close", finish);
			child.once("exit", killTree);
			if (child.pid) signalProcessTree(child.pid, "SIGTERM");
			else child.kill("SIGTERM");
			if (child.exitCode !== null || child.signalCode !== null) killTree();
		});
		entry.child = null;
		this.saveState(name);
		return { success: true, message: `Process "${name}" stopped.` };
	}

	/**
	 * Restart a process (reuse original spec).
	 */
	async restart(name: string): Promise<HubProcessState> {
		await this.stop(name);
		const entry = this.processes.get(name);
		const spec = entry?.spec;
		if (!spec) {
			throw new Error(`Process "${name}" has no spec to restart.`);
		}

		return this.start({ ...spec });
	}

	/**
	 * Wait for a process to reach a state or match output.
	 */
	async wait(
		name: string,
		options: {
			for?: "ready" | "exit";
			pattern?: string;
			timeout?: number;
			signal?: AbortSignal;
		} = {},
	): Promise<{ success: boolean; message: string; state?: HubProcessState }> {
		const entry = this.processes.get(name);
		if (!entry) {
			return { success: false, message: `Process "${name}" not found.` };
		}

		const forWhat = options.for ?? "ready";
		const pattern = options.pattern;
		const timeout = (options.timeout ?? 60) * 1000;

		return new Promise(resolve => {
			const child = entry.child;
			let settled = false;
			const finish = (result: {
				success: boolean;
				message: string;
				state?: HubProcessState;
			}) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				clearInterval(poll);
				child?.off("close", check);
				options.signal?.removeEventListener("abort", abort);
				resolve(result);
			};
			const abort = () =>
				finish({
					success: false,
					message: "Process wait aborted.",
					state: this.getState(name),
				});
			const timer = setTimeout(() => {
				finish({
					success: false,
					message: `Wait timed out after ${timeout}ms.`,
					state: this.getState(name),
				});
			}, timeout);

			const check = () => {
				if (!pattern && forWhat === "ready") {
					if (entry.status === "ready" || entry.status === "running") {
						clearTimeout(timer);
						finish({
							success: true,
							message: `Process "${name}" is ${entry.status}.`,
							state: this.getState(name),
						});
						return;
					}
				} else if (!pattern && forWhat === "exit") {
					if (
						entry.status === "exited" ||
						entry.status === "killed" ||
						entry.status === "failed"
					) {
						clearTimeout(timer);
						finish({
							success: true,
							message: `Process "${name}" exited (code: ${entry.exitCode}, signal: ${entry.signal}).`,
							state: this.getState(name),
						});
						return;
					}
				}

				// Check pattern in output
				if (pattern) {
					const allOutput = entry.output.text;
					if (allOutput.includes(pattern)) {
						clearTimeout(timer);
						finish({
							success: true,
							message: `Pattern "${pattern}" found in process output.`,
							state: this.getState(name),
						});
						return;
					}
				}
			};

			// Poll every 200ms
			const poll = setInterval(() => {
				check();
			}, 200);

			child?.on("close", check);

			// Check immediately, including cancellation before listener registration.
			options.signal?.addEventListener("abort", abort, { once: true });
			if (options.signal?.aborted) abort();
			else check();
		});
	}

	/** Close owned launches while explicitly detached processes remain running. */
	close(): Promise<void> {
		if (!this.closing) {
			// Establish closed admission before any async cleanup begins.
			const done = Promise.withResolvers<void>();
			this.closing = done.promise;
			void Promise.allSettled(
				[...this.processes.values()]
					.filter(entry => !entry.spec.detached)
					.map(entry => this.stop(entry.name)),
			).then(results => {
				const errors = results
					.filter(result => result.status === "rejected")
					.map(result => result.reason);
				if (errors.length)
					done.reject(
						new AggregateError(errors, "Named process cleanup failed"),
					);
				else done.resolve();
			});
		}
		return this.closing;
	}

	/**
	 * Clean up all processes.
	 */
	cleanupAll(): void {
		for (const entry of this.processes.values()) {
			if (entry.child) {
				if (entry.child.pid) killProcessTree(entry.child.pid);
				else entry.child.kill("SIGKILL");
				entry.child = null;
			}
			if (entry.logStream) {
				entry.logStream.end();
			}
			entry.status = "killed";
		}
		this.processes.clear();
	}

	// ── State management ────────────────────────────────────────────────────

	private entryToState(entry: ProcessEntry): HubProcessState {
		return {
			name: entry.name,
			spec: entry.spec,
			pid: entry.child?.pid,
			status: entry.status,
			startTime: entry.startTime,
			exitCode: entry.exitCode,
			signal: entry.signal ?? undefined,
			logCursor: entry.lastCursor,
			restartCount: entry.restartCount,
		};
	}

	private getState(name: string): HubProcessState {
		const entry = this.processes.get(name);
		return entry
			? this.entryToState(entry)
			: { name, spec: {} as HubProcessSpec, status: "failed", restartCount: 0 };
	}

	private saveState(name: string): void {
		const entry = this.processes.get(name);
		if (!entry) return;

		const state = this.entryToState(entry);
		const path = this.getStatePath(name);
		try {
			mkdirSync(join(path, ".."), { recursive: true });
			const tmp = `${path}.tmp`;
			writeFileSync(tmp, JSON.stringify(state, null, 2));
			renameSync(tmp, path);
		} catch {
			// Ignore state save errors
		}
	}
}

/** Global default HubProcessManager instance. */
export const defaultHub = new HubProcessManager();

// Re-export fs functions we need
import { renameSync, writeFileSync } from "node:fs";
