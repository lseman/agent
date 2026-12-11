// ── Eval Kernel Manager ──────────────────────────────────────────────────────
// Manages persistent Python and JS kernel subprocesses with JSON-lines protocol.
// Each kernel maintains state across calls (imports, variables, etc.).
// An unavailable interpreter returns an explicit evaluation error.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killProcessTree } from "../../utilities/process-scope.ts";
import {
	EvaluationAdmission,
	EvaluationAdmissionError,
	EvaluationCancelled,
} from "./evaluation-admission.ts";
import {
	KernelDiagnostics,
	KernelFrameDecoder,
	type KernelResponse,
} from "./kernel-protocol.ts";
import { JS_KERNEL_SCRIPT, PYTHON_KERNEL_SCRIPT } from "./kernel-scripts.ts";

// ── Config ───────────────────────────────────────────────────────────────────

export interface EvalKernelConfig {
	pythonPath?: string;
	jsPath?: string;
	maxConcurrent?: number;
	/** Maximum waiting evaluations per language (default 32). */
	maxQueued?: number;
	defaultTimeoutMs?: number;
	cwd?: string;
}

// ── Types ────────────────────────────────────────────────────────────────────

export type KernelToolCall = (
	name: string,
	args: Record<string, unknown>,
) => Promise<{ content: string; isError: boolean }>;

interface PendingRequest {
	callTool?: KernelToolCall;
	toolCalls: number;
	activeToolCalls: number;
	id: string;
	resolve: (value: EvalResult) => void;
	reject: (reason: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

export interface EvalResult {
	status: "success" | "error" | "timeout";
	output: string;
	error?: string;
}

export interface KernelState {
	available: boolean;
	launched: boolean;
	pid?: number;
	requestCount: number;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const DEFAULT_PYTHON = "python3";
const DEFAULT_JS = "bun";
const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_TIMEOUT_MS = 30_000;

// ── Generic Kernel (shared Python/JS logic) ──────────────────────────────────

abstract class BaseKernel {
	protected process: ChildProcessWithoutNullStreams | null = null;
	protected scriptPath: string | null = null;
	private pending = new Map<string, PendingRequest>();
	protected launched = false;
	protected available = false;
	protected requestCount = 0;
	private maxConcurrent: number;
	private timeoutMs: number;
	protected cwd: string;
	private decoder = new KernelFrameDecoder();
	private diagnostics = new KernelDiagnostics();
	private starting?: Promise<boolean>;
	private stopping?: Promise<void>;
	private processClosed?: Promise<void>;
	private lifecycleVersion = 0;

	constructor(
		protected readonly pythonPath: string,
		protected readonly jsPath: string,
		config: EvalKernelConfig,
	) {
		this.maxConcurrent = config.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
		this.timeoutMs = config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.cwd = config.cwd ?? process.cwd();
	}

	protected abstract getKernelScript(): string;
	protected abstract getInterpreter(): string;
	protected abstract getUnavailableMessage(): string;

	protected abstract spawnProcess(
		scriptPath: string,
	): ChildProcessWithoutNullStreams;

	private processResponse(resp: KernelResponse): void {
		if (resp.status === "tool_call") {
			const request = this.pending.get(resp.id);
			if (!request) return;
			const child = this.process;
			const reply = (result: { content: string; isError: boolean }) => {
				if (this.pending.get(resp.id) !== request || this.process !== child)
					return;
				let frame = JSON.stringify({
					type: "tool_result",
					id: resp.id,
					callId: resp.callId,
					result,
				});
				if (Buffer.byteLength(frame, "utf8") > 128 * 1024)
					frame = JSON.stringify({
						type: "tool_result",
						id: resp.id,
						callId: resp.callId,
						result: {
							content:
								"Nested tool result exceeded 128KiB; request a smaller result",
							isError: true,
						},
					});
				child?.stdin.write(`${frame}\n`);
			};
			if (
				!request.callTool ||
				request.activeToolCalls >= 32 ||
				++request.toolCalls > 100
			) {
				reply({
					content: "Tool composition unavailable or call budget exceeded",
					isError: true,
				});
				return;
			}
			request.activeToolCalls++;
			void Promise.resolve()
				.then(() => request.callTool?.(resp.name ?? "", resp.args ?? {}))
				.then(
					result =>
						reply(
							result ?? { content: "Tool bridge unavailable", isError: true },
						),
					error =>
						reply({
							content: error instanceof Error ? error.message : String(error),
							isError: true,
						}),
				)
				.finally(() => {
					request.activeToolCalls--;
				});
			return;
		}
		if (resp && this.pending.has(resp.id)) {
			// biome-ignore lint/style/noNonNullAssertion: safe after has() check
			const { resolve, timer } = this.pending.get(resp.id)!;
			clearTimeout(timer);
			this.pending.delete(resp.id);
			const raw = this.diagnostics.take();
			const diagnostic = [
				resp.stderr ? `[stderr]\n${resp.stderr}` : "",
				raw ? `[kernel stderr]\n${raw}` : "",
			]
				.filter(Boolean)
				.join("\n");
			if (resp.status === "success")
				resolve({
					status: "success",
					output: [resp.output, diagnostic].filter(Boolean).join("\n"),
				});
			else if (resp.status === "error")
				resolve({
					status: "error",
					output: "",
					error: [resp.error ?? "Unknown", diagnostic]
						.filter(Boolean)
						.join("\n"),
				});
			else resolve({ status: "timeout", output: "", error: "timed out" });
		}
	}

	private failProtocol(error: unknown): void {
		const pending = [...this.pending.values()];
		this.pending.clear();
		for (const request of pending) clearTimeout(request.timer);
		void this.stop().then(
			() => {
				for (const request of pending)
					request.reject(
						error instanceof Error ? error : new Error(String(error)),
					);
			},
			error => {
				for (const request of pending) request.reject(error);
			},
		);
	}

	start(): Promise<boolean> {
		if (this.starting) return this.starting;
		const work = this.startKernel();
		this.starting = work;
		const clearStarting = () => {
			if (this.starting === work) this.starting = undefined;
		};
		void work.then(clearStarting, clearStarting);
		return work;
	}

	private async startKernel(): Promise<boolean> {
		if (this.stopping) await this.stopping;
		if (this.launched) return this.available;
		let version = this.lifecycleVersion;
		if (this.process) {
			const closing = this.stop();
			version = this.lifecycleVersion;
			await closing;
		}
		if (version !== this.lifecycleVersion) return false;
		const script = this.getKernelScript();

		try {
			// Write script to temp file (Bun needs file, Python can use -c)
			const dir = mkdtempSync(join(tmpdir(), "logician-kernel-"));
			const scriptPath = join(dir, `kernel-${randomUUID().slice(0, 8)}.js`);
			writeFileSync(scriptPath, script, "utf8");
			this.scriptPath = scriptPath;

			this.process = this.spawnProcess(scriptPath);
			const child = this.process;
			this.processClosed = new Promise(resolve =>
				child.once("close", () => resolve()),
			);
			child.stdin.on("error", error => {
				if (this.process !== child) return;
				this.available = false;
				this.launched = false;
				for (const { reject, timer } of this.pending.values()) {
					clearTimeout(timer);
					reject(new Error(`kernel input error: ${error.message}`));
				}
				this.pending.clear();
			});
			this.decoder = new KernelFrameDecoder();
			this.diagnostics = new KernelDiagnostics();

			this.process.stdout.on("data", (data: Buffer | string) => {
				if (this.process !== child) return;
				try {
					for (const response of this.decoder.push(data))
						this.processResponse(response);
				} catch (error) {
					this.failProtocol(error);
				}
			});

			this.process.stderr.on("data", (data: Buffer | string) => {
				if (this.process === child) this.diagnostics.append(data);
			});

			this.process.on("error", err => {
				this.available = false;
				for (const { reject, timer } of this.pending.values()) {
					clearTimeout(timer);
					reject(new Error(`kernel process error: ${err.message}`));
				}
				this.pending.clear();
			});

			this.process.on("close", (code, signal) => {
				if (this.process !== child) return;
				this.launched = false;
				this.available = false;
				try {
					const response = this.decoder.finish();
					if (response) this.processResponse(response);
				} catch (error) {
					this.failProtocol(error);
					return;
				}
				for (const { reject, timer } of this.pending.values()) {
					clearTimeout(timer);
					reject(
						new Error(
							`kernel exited (code:${code}, signal:${signal})${this.diagnostics.text() ? `\n[kernel stderr]\n${this.diagnostics.text()}` : ""}`,
						),
					);
				}
				this.pending.clear();
			});

			// Confirm startup with test request
			const testId = `test_${randomUUID()}`;
			await new Promise<void>((resolve, reject) => {
				const t = setTimeout(() => reject(new Error("startup timeout")), 5000);
				this.pending.set(testId, {
					id: testId,
					toolCalls: 0,
					activeToolCalls: 0,
					resolve: () => {
						clearTimeout(t);
						resolve();
					},
					reject,
					timer: t,
				});
				this.process?.stdin?.write(
					`${JSON.stringify({
						id: testId,
						code: "print('ok')",
					})}\n`,
				);
			});

			if (this.process !== child) return false;
			this.launched = true;
			this.available = true;
			return true;
		} catch {
			this.launched = false;
			this.available = false;
			await this.stop();
			return false;
		}
	}

	async eval(
		code: string,
		timeoutMs?: number,
		reset = false,
		callTool?: KernelToolCall,
	): Promise<EvalResult> {
		if (!this.available || !this.launched) {
			const ok = await this.start();
			if (!ok)
				return {
					status: "error",
					output: "",
					error: this.getUnavailableMessage(),
				};
		}
		if (this.pending.size >= this.maxConcurrent) {
			return {
				status: "error",
				output: "",
				error: `at max concurrency (${this.maxConcurrent})`,
			};
		}

		return new Promise<EvalResult>((resolve, reject) => {
			const id = randomUUID();
			const to = timeoutMs ?? this.timeoutMs;
			const timer = setTimeout(() => {
				if (this.pending.has(id)) {
					this.pending.delete(id);
					void this.stop().then(
						() =>
							resolve({
								status: "timeout",
								output: "",
								error: `timed out after ${to}ms; kernel state was reset`,
							}),
						reject,
					);
				}
			}, to);

			this.pending.set(id, {
				id,
				resolve,
				reject,
				timer,
				callTool,
				toolCalls: 0,
				activeToolCalls: 0,
			});

			if (this.process?.stdin && !this.process.stdin.destroyed) {
				this.process.stdin.write(`${JSON.stringify({ id, code, reset })}\n`);
				this.requestCount++;
			} else {
				clearTimeout(timer);
				this.pending.delete(id);
				this.available = false;
				resolve({ status: "error", output: "", error: "kernel died" });
			}
		});
	}

	get state(): KernelState {
		return {
			available: this.available,
			launched: this.launched,
			pid: this.process?.pid,
			requestCount: this.requestCount,
		};
	}

	stop(): Promise<void> {
		this.lifecycleVersion++;
		if (this.stopping) return this.stopping;
		const child = this.process;
		const closed = this.processClosed;
		const scriptPath = this.scriptPath;
		this.process = null;
		this.processClosed = undefined;
		this.scriptPath = null;
		this.launched = false;
		this.available = false;
		for (const { reject, timer } of this.pending.values()) {
			clearTimeout(timer);
			reject(new Error("kernel stopped; state was reset"));
		}
		this.pending.clear();
		const work = (async () => {
			child?.stdin.destroy();
			if (child?.pid) killProcessTree(child.pid);
			await closed;
			if (scriptPath)
				rmSync(join(scriptPath, ".."), { recursive: true, force: true });
		})();
		this.stopping = work;
		const clearStopping = () => {
			if (this.stopping === work) this.stopping = undefined;
		};
		void work.then(clearStopping, clearStopping);
		return work;
	}
}

// ── Python Kernel ────────────────────────────────────────────────────────────

class PythonKernel extends BaseKernel {
	protected getKernelScript(): string {
		return PYTHON_KERNEL_SCRIPT;
	}
	protected getInterpreter(): string {
		return this.pythonPath ?? DEFAULT_PYTHON;
	}
	protected getUnavailableMessage(): string {
		return "Python kernel not available. Install Python 3.";
	}
	protected spawnProcess(_scriptPath: string): ChildProcessWithoutNullStreams {
		return spawn(
			this.pythonPath ?? DEFAULT_PYTHON,
			["-c", this.getKernelScript()],
			{
				stdio: ["pipe", "pipe", "pipe"],
				detached: process.platform !== "win32",
				cwd: this.cwd,
				env: { ...process.env, PYTHONUNBUFFERED: "1" },
			},
		);
	}
}

// ── JS Kernel ────────────────────────────────────────────────────────────────

class JSKernel extends BaseKernel {
	protected getKernelScript(): string {
		return JS_KERNEL_SCRIPT;
	}
	protected getInterpreter(): string {
		return this.jsPath ?? DEFAULT_JS;
	}
	protected getUnavailableMessage(): string {
		return "JS kernel not available. Install Bun.";
	}
	protected spawnProcess(scriptPath: string): ChildProcessWithoutNullStreams {
		return spawn(this.jsPath ?? DEFAULT_JS, [scriptPath], {
			stdio: ["pipe", "pipe", "pipe"],
			detached: process.platform !== "win32",
			cwd: this.cwd,
		});
	}
}

// ── Kernel Manager ───────────────────────────────────────────────────────────

export interface KernelManagerConfig extends EvalKernelConfig {}

export interface KernelManager {
	python: PythonKernel;
	js: JSKernel;
	eval(options: {
		language: "python" | "js";
		code: string;
		timeoutMs?: number;
		reset?: boolean;
		signal?: AbortSignal;
		callTool?: KernelToolCall;
	}): Promise<EvalResult>;
	pythonState(): KernelState;
	jsState(): KernelState;
	stop(): Promise<void>;
}

export function createKernelManager(
	config: EvalKernelConfig = {},
): KernelManager {
	const python = new PythonKernel(
		config.pythonPath ?? DEFAULT_PYTHON,
		config.jsPath ?? DEFAULT_JS,
		config,
	);
	const js = new JSKernel(
		config.pythonPath ?? DEFAULT_PYTHON,
		config.jsPath ?? DEFAULT_JS,
		config,
	);

	type EvalOptions = Parameters<KernelManager["eval"]>[0];
	const queues = {
		python: new EvaluationAdmission(
			config.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
			config.maxQueued ?? 32,
		),
		js: new EvaluationAdmission(
			config.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
			config.maxQueued ?? 32,
		),
	};
	async function lazyEval(options: EvalOptions): Promise<EvalResult> {
		if (options.language !== "python" && options.language !== "js")
			return {
				status: "error",
				output: "",
				error: "Evaluation language must be python or js",
			};
		const timeoutMs =
			options.timeoutMs ?? config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
		if (
			!Number.isSafeInteger(timeoutMs) ||
			timeoutMs < 1 ||
			timeoutMs > 2_147_483_647
		)
			return {
				status: "error",
				output: "",
				error:
					"Evaluation timeout must be a positive integer up to 2147483647ms",
			};
		try {
			return await queues[options.language].run(
				signal => evaluateKernel({ ...options, signal }),
				{ signal: options.signal, timeoutMs },
			);
		} catch (error) {
			if (error instanceof EvaluationCancelled)
				return {
					status: error.timedOut ? "timeout" : "error",
					output: "",
					error: `${error.message}${error.admitted ? "; kernel state was reset" : " before execution"}`,
				};
			if (error instanceof EvaluationAdmissionError)
				return { status: "error", output: "", error: error.message };
			throw error;
		}
	}
	async function evaluateKernel(options: EvalOptions): Promise<EvalResult> {
		const k = options.language === "python" ? python : js;
		const signal = options.signal;
		if (signal?.aborted)
			return {
				status: "error",
				output: "",
				error: "Evaluation aborted before execution",
			};
		let stopping: Promise<void> | undefined;
		const abort = () => {
			stopping ??= k.stop();
			void stopping.catch(() => {});
		};
		signal?.addEventListener("abort", abort, { once: true });
		try {
			let result: EvalResult;
			try {
				result = await k.eval(
					options.code,
					options.timeoutMs,
					options.reset,
					options.callTool,
				);
			} catch (error) {
				if (!signal?.aborted) throw error;
				result = { status: "error", output: "" };
			}
			if (signal?.aborted) {
				await stopping;
				return {
					status: "error",
					output: "",
					error: "Evaluation aborted; kernel state was reset",
				};
			}
			return result;
		} finally {
			signal?.removeEventListener("abort", abort);
		}
	}

	return {
		python,
		js,
		eval: lazyEval,
		pythonState: () => python.state,
		jsState: () => js.state,
		stop: async () => {
			await Promise.all([queues.python.close(), queues.js.close()]);
			const results = await Promise.allSettled([python.stop(), js.stop()]);
			const errors = results.flatMap(result =>
				result.status === "rejected" ? [result.reason] : [],
			);
			if (errors.length)
				throw new AggregateError(errors, "Kernel shutdown failed");
		},
	};
}
