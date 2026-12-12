import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import path from "node:path";
import { assertTimeoutMs } from "../contracts/timeouts.ts";

const OUTPUT_LIMIT = 100_000;

export interface ProcessResult {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	durationMs: number;
	timedOut: boolean;
	captureError?: string;
}

export async function runProcess(
	command: string,
	args: string[],
	options: {
		cwd: string;
		timeoutMs?: number;
		env?: NodeJS.ProcessEnv;
		stdoutPath?: string;
		stderrPath?: string;
	},
): Promise<ProcessResult> {
	assertTimeoutMs(options.timeoutMs);
	const started = performance.now();
	const outputFile = (file?: string) => {
		if (!file) return undefined;
		mkdirSync(path.dirname(file), { recursive: true });
		return openSync(file, "wx", 0o600);
	};
	let stdoutFile: number | undefined;
	let stderrFile: number | undefined;
	try {
		stdoutFile = outputFile(options.stdoutPath);
		stderrFile = outputFile(options.stderrPath);
		return await new Promise<ProcessResult>(resolve => {
			const child = spawn(command, args, {
				cwd: options.cwd,
				env: options.env ?? process.env,
				stdio: ["ignore", "pipe", "pipe"],
				detached: process.platform !== "win32",
			});
			let stdout = "";
			let stderr = "";
			let timedOut = false;
			let captureError: string | undefined;
			const terminate = (signal: NodeJS.Signals) => {
				if (!child.pid) return;
				try {
					process.kill(
						process.platform === "win32" ? child.pid : -child.pid,
						signal,
					);
				} catch {
					child.kill(signal);
				}
			};
			const persist = (file: number | undefined, chunk: string) => {
				if (file === undefined || captureError) return;
				try {
					writeSync(file, chunk);
				} catch (error) {
					captureError = error instanceof Error ? error.message : String(error);
					terminate("SIGKILL");
				}
			};
			let forceTimer: NodeJS.Timeout | undefined;
			const timer = options.timeoutMs
				? setTimeout(() => {
						timedOut = true;
						terminate("SIGTERM");
						forceTimer = setTimeout(() => terminate("SIGKILL"), 2000);
					}, options.timeoutMs)
				: undefined;
			// Decode across chunk boundaries and cap retention during execution,
			// not only after a potentially long-running agent has exited.
			child.stdout.setEncoding("utf8");
			child.stderr.setEncoding("utf8");
			child.stdout.on("data", (chunk: string) => {
				persist(stdoutFile, chunk);
				stdout = (stdout + chunk).slice(-OUTPUT_LIMIT);
			});
			child.stderr.on("data", (chunk: string) => {
				persist(stderrFile, chunk);
				stderr = (stderr + chunk).slice(-OUTPUT_LIMIT);
			});
			child.on("error", error => {
				persist(stderrFile, `${error.message}\n`);
				stderr = `${stderr}${error.message}\n`.slice(-OUTPUT_LIMIT);
			});
			child.on("close", exitCode => {
				if (timer) clearTimeout(timer);
				if (forceTimer) clearTimeout(forceTimer);
				resolve({
					exitCode,
					stdout,
					stderr,
					durationMs: Math.round(performance.now() - started),
					timedOut,
					...(captureError ? { captureError } : {}),
				});
			});
		});
	} finally {
		try {
			if (stdoutFile !== undefined) closeSync(stdoutFile);
		} finally {
			if (stderrFile !== undefined) closeSync(stderrFile);
		}
	}
}
