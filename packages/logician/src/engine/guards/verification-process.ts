import { spawn } from "node:child_process";
import type { AcceptanceVerification } from "../contracts/acceptance.ts";

export interface AcceptanceVerificationResult {
	command: string;
	result: "passed" | "failed";
	summary?: string | undefined;
}

/** Owns a verification process until its output pipes close, including on abort. */
export function runAcceptanceVerification(
	verification: AcceptanceVerification,
	options: { cwd?: string | undefined; signal?: AbortSignal | undefined },
): Promise<AcceptanceVerificationResult> {
	const failed = (summary: string): AcceptanceVerificationResult => ({
		command: verification.command,
		result: "failed",
		summary,
	});
	if (options.signal?.aborted) return Promise.resolve(failed("Aborted"));
	const timeoutMs = verification.timeoutMs ?? 30_000;
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647)
		return Promise.resolve(failed("Invalid verification timeout"));
	return new Promise(resolve => {
		const child = spawn("bash", ["-c", verification.command], {
			cwd: verification.cwd ?? options.cwd,
			stdio: ["ignore", "pipe", "pipe"],
			detached: process.platform !== "win32",
		});
		let failure: string | undefined;
		let bytes = 0;
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		const kill = () => {
			if (!child.pid) return;
			try {
				process.kill(
					process.platform === "win32" ? child.pid : -child.pid,
					"SIGKILL",
				);
			} catch {
				try {
					child.kill("SIGKILL");
				} catch {
					/* Already exited. */
				}
			}
		};
		const fail = (reason: string) => {
			failure ??= reason;
			kill();
		};
		const abort = () => fail("Aborted");
		const capture = (chunks: Buffer[]) => (chunk: Buffer) => {
			bytes += chunk.length;
			if (bytes > 1024 * 1024) fail("Verification output exceeded 1 MiB");
			else chunks.push(chunk);
		};
		child.stdout.on("data", capture(stdout));
		child.stderr.on("data", capture(stderr));
		const timer = setTimeout(
			() => fail(`Timeout after ${timeoutMs}ms`),
			timeoutMs,
		);
		child.once("error", error => {
			failure ??= error.message;
		});
		child.once("exit", kill);
		child.once("close", (code, signal) => {
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", abort);
			child.off("exit", kill);
			const output = Buffer.concat(code === 0 ? stdout : stderr)
				.toString("utf8")
				.trim();
			const passed =
				!failure && (code === 0 || verification.allowFailure === true);
			resolve({
				command: verification.command,
				result: passed ? "passed" : "failed",
				summary: (
					failure ??
					(code === 0
						? output
						: `Exit ${code ?? signal ?? "unknown"}${output ? `: ${output}` : ""}`)
				).slice(0, 500),
			});
		});
		if (options.signal?.aborted) abort();
		else options.signal?.addEventListener("abort", abort, { once: true });
	});
}
