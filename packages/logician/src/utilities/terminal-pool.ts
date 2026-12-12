// ── TerminalPool ───────────────────────────────────────────────
// Maintains long-lived interactive shell sessions so that environment variables,
// working directory changes, and shell functions persist across tool calls.

import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	type DetachedProcessScope,
	getDetachedProcessScope,
} from "./process-scope.ts";
import {
	MAX_PERSISTENT_TERMINALS,
	terminalSlotBudget,
} from "./resource-budget.ts";
import {
	getShellConfig,
	getShellEnv,
	killProcessTree,
	trackDetachedChildPid,
	untrackDetachedChildPid,
} from "./shell.ts";
import { TerminalOutputDecoder } from "./terminal-output.ts";
import {
	formatTruncationNotice,
	makeUpdateThrottler,
	OutputAccumulator,
} from "./truncate.ts";

export interface PersistentTerminalSession {
	id: string;
	cwd: string;
	child: ChildProcess;
	closed: Promise<void>;
	createdAt: number;
	busy: boolean;
	buffer: string;
	errBuffer: string;
}

export interface PersistentExecutionResult {
	content: string;
	exitCode: number | null;
	signal: string | null;
	status: "completed" | "failed" | "timed_out" | "aborted";
	terminalId: string;
	details?: Record<string, unknown>;
}

export class TerminalPool {
	private terminals = new Map<string, PersistentTerminalSession>();
	private readonly retiring = new Set<Promise<void>>();
	constructor(private readonly maxTerminals = MAX_PERSISTENT_TERMINALS) {
		if (!Number.isSafeInteger(maxTerminals) || maxTerminals < 1)
			throw new Error("Invalid persistent terminal limit");
	}

	getTerminal(id = "default"): PersistentTerminalSession | undefined {
		return this.terminals.get(id);
	}

	getOrCreate(id = "default", cwd?: string): PersistentTerminalSession {
		if (id.length > 128)
			throw new Error("Persistent terminal ID exceeds 128 characters");
		const existing = this.terminals.get(id);
		if (
			existing &&
			!existing.child.killed &&
			existing.child.exitCode === null
		) {
			return existing;
		}
		if (existing) this.terminals.delete(id);
		if (this.terminals.size >= this.maxTerminals)
			throw new Error(
				`Persistent terminal limit reached (${this.maxTerminals}); close a terminal before creating another`,
			);

		const resolvedCwd = cwd || process.cwd();
		const { shell } = getShellConfig();
		const shellEnv = getShellEnv(resolvedCwd);
		try {
			terminalSlotBudget.reserve(0, 1);
		} catch {
			throw new Error("Process persistent terminal limit reached (64)");
		}
		let slotReleased = false;
		const releaseSlot = () => {
			if (!slotReleased) {
				slotReleased = true;
				terminalSlotBudget.release(0, 1);
			}
		};

		// Launch shell with stdin/stdout/stderr pipes
		let child: ChildProcess;
		try {
			child = spawn(shell, ["--noprofile", "--norc", "-s"], {
				cwd: resolvedCwd,
				stdio: ["pipe", "pipe", "pipe"],
				env: shellEnv,
				detached: process.platform !== "win32",
			});
		} catch (error) {
			releaseSlot();
			throw error;
		}

		const closed = new Promise<void>(resolve =>
			child.once("close", () => resolve()),
		);
		if (child.pid && process.platform !== "win32") {
			trackDetachedChildPid(child.pid, closed);
		}

		child.stdin?.on("error", () => {});

		const session: PersistentTerminalSession = {
			id,
			cwd: resolvedCwd,
			child,
			closed,
			createdAt: Date.now(),
			busy: false,
			buffer: "",
			errBuffer: "",
		};

		child.on("close", () => {
			releaseSlot();
			if (child.pid) untrackDetachedChildPid(child.pid);
			if (this.terminals.get(id) === session) this.terminals.delete(id);
		});

		child.on("error", () => {
			releaseSlot();
			if (child.pid) untrackDetachedChildPid(child.pid);
			if (this.terminals.get(id) === session) this.terminals.delete(id);
		});

		this.terminals.set(id, session);
		return session;
	}

	async execute(
		id = "default",
		command: string,
		options: {
			cwd?: string;
			timeout?: number;
			signal?: AbortSignal;
			onUpdate?: (delta: string) => void;
		} = {},
	): Promise<PersistentExecutionResult> {
		if (options.signal?.aborted) {
			return {
				content: "Command aborted",
				exitCode: null,
				signal: null,
				status: "aborted",
				terminalId: id,
			};
		}
		let session: PersistentTerminalSession;
		try {
			session = this.getOrCreate(id, options.cwd);
		} catch (error) {
			return {
				content: String(error),
				exitCode: null,
				signal: null,
				status: "failed",
				terminalId: id,
			};
		}

		if (session.busy) {
			return {
				content: `Error: Persistent terminal "${id}" is currently busy executing another command.`,
				exitCode: null,
				signal: null,
				status: "failed",
				terminalId: id,
			};
		}

		session.busy = true;
		const execId = randomBytes(6).toString("hex");
		const delimiterPrefix = `__LOGICIAN_DELIM_${execId}_`;
		const decoder = new TerminalOutputDecoder(execId);
		const startedAt = Date.now();

		const accumulator = new OutputAccumulator({
			tempFilePrefix: `terminal-${execId}`,
		});
		accumulator.setSourceStreams(session.child.stdout, session.child.stderr);
		const throttledUpdate = makeUpdateThrottler();

		return new Promise<PersistentExecutionResult>(resolve => {
			let settled = false;
			let timeoutHandle: NodeJS.Timeout | undefined;
			let retirement: Promise<void> | undefined;

			const cleanup = () => {
				if (timeoutHandle) clearTimeout(timeoutHandle);
				session.child.stdout?.removeListener("data", onStdout);
				session.child.stderr?.removeListener("data", onStderr);
				session.child.removeListener("close", onClose);
				session.child.removeListener("error", onError);
				options.signal?.removeEventListener("abort", onAbort);
			};

			const finish = (result: PersistentExecutionResult) => {
				if (!settled) {
					settled = true;
					cleanup();
					accumulator.append(decoder.flush());
					accumulator.finish();
					void Promise.all([accumulator.closeTempFile(), retirement]).then(
						() => {
							session.busy = false;
							const snapshot = accumulator.snapshot({
								persistIfTruncated: true,
							});
							const hint =
								snapshot.truncation.truncated && snapshot.fullOutputPath
									? formatTruncationNotice(
											`Full output: ${snapshot.fullOutputPath}`,
										)
									: "";
							resolve({
								...result,
								content: (snapshot.content || result.content) + hint,
								details: {
									...result.details,
									durationMs: Date.now() - startedAt,
									truncation: snapshot.truncation,
									fullOutputPath: snapshot.fullOutputPath,
								},
							});
						},
						error => {
							session.busy = false;
							resolve({
								...result,
								status: "failed",
								content: `Failed to persist terminal output: ${String(error)}`,
							});
						},
					);
				}
			};

			const onClose = (code: number | null, signal: string | null) => {
				const snapshot = accumulator.snapshot();
				finish({
					content:
						snapshot.content ||
						(code !== 0 && code !== null
							? `Process exited with code ${code}`
							: "(no output)"),
					exitCode: code,
					signal,
					status: code === 0 ? "completed" : "failed",
					terminalId: id,
				});
			};

			const onError = (error: Error) => {
				if (settled) return;
				retirement = this.close(id);
				finish({
					content: `Persistent terminal failed: ${error.message}`,
					exitCode: null,
					signal: null,
					status: "failed",
					terminalId: id,
				});
			};
			session.child.once("error", onError);
			session.child.once("close", onClose);

			const onAbort = () => {
				// Piped shells have no terminal line discipline: writing Ctrl+C is data.
				// Retire the shell so an interrupted command cannot contaminate a later run.
				retirement = this.close(id);
				finish({
					content: accumulator.snapshot().content || "Command aborted",
					exitCode: null,
					signal: "SIGKILL",
					status: "aborted",
					terminalId: id,
				});
			};

			if (options.timeout && options.timeout > 0) {
				timeoutHandle = setTimeout(() => {
					retirement = this.close(id);
					finish({
						content:
							accumulator.snapshot().content ||
							`Command timed out after ${options.timeout}s`,
						exitCode: null,
						signal: "SIGKILL",
						status: "timed_out",
						terminalId: id,
					});
				}, options.timeout * 1000);
			}

			const onStdout = (chunk: Buffer) => {
				if (settled) return;
				const frame = decoder.push(chunk);
				accumulator.append(frame.output);
				if (options.onUpdate && frame.output.length) {
					throttledUpdate(() =>
						options.onUpdate?.(accumulator.snapshot().content),
					);
				}
				if (frame.exitCode !== undefined) {
					finish({
						content: "(no output)",
						exitCode: frame.exitCode,
						signal: null,
						status: frame.exitCode === 0 ? "completed" : "failed",
						terminalId: id,
					});
				}
			};

			const onStderr = (chunk: Buffer) => {
				accumulator.append(chunk);
				if (options.onUpdate) {
					throttledUpdate(() => {
						options.onUpdate?.(accumulator.snapshot().content);
					});
				}
			};

			session.child.stdout?.on("data", onStdout);
			session.child.stderr?.on("data", onStderr);

			if (options.signal) {
				if (options.signal.aborted) {
					onAbort();
					return;
				}
				options.signal.addEventListener("abort", onAbort, { once: true });
			}

			// Write wrapped command to persistent shell stdin
			const script = [
				`{`,
				command,
				`} 2>&1`,
				`__LOGICIAN_EXIT=$?`,
				`printf '%s\\n' "${delimiterPrefix}\${__LOGICIAN_EXIT}__"`,
				"",
			].join("\n");

			try {
				session.child.stdin?.write(script, error => {
					if (error) onError(error);
				});
			} catch (err) {
				onError(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	close(id: string): Promise<void> {
		const session = this.terminals.get(id);
		if (session) {
			if (session.child.pid) {
				killProcessTree(session.child.pid);
				untrackDetachedChildPid(session.child.pid);
			} else {
				session.child.kill("SIGKILL");
			}
			if (this.terminals.get(id) === session) this.terminals.delete(id);
			return session.closed;
		}
		return Promise.resolve();
	}

	async closeAll(): Promise<void> {
		const pending = [
			...this.retiring,
			...[...this.terminals.keys()].map(id => this.close(id)),
		];
		await Promise.all(pending);
	}
}

/** Global default TerminalPool instance. */
export const defaultPersistentTerminalManager = new TerminalPool();

const scopedPools = new WeakMap<DetachedProcessScope, TerminalPool>();

/** Persistent shell names belong to their runtime; standalone tools use the default. */
export function getPersistentTerminalManager(): TerminalPool {
	const scope = getDetachedProcessScope();
	if (!scope) return defaultPersistentTerminalManager;
	let pool = scopedPools.get(scope);
	if (!pool) {
		pool = new TerminalPool();
		scopedPools.set(scope, pool);
	}
	return pool;
}
