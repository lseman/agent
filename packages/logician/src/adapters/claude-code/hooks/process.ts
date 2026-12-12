// Process.
import { spawn } from "node:child_process";

import { CancellationScope } from "../../../engine/lifecycle/cancellation-scope.ts";

// ── Shell execution ──────────────────────────────────────────────────────────

export function runShellCommand(
	command: string,
	options: {
		cwd: string;
		env: NodeJS.ProcessEnv;
		input: string;
		timeoutMs: number;
		signal?: AbortSignal | undefined;
	},
): Promise<{ stdout: string; stderr: string; code: number | null }> {
	const scope = new CancellationScope({
		operation: "plugin shell hook",
		parent: options.signal,
		timeoutMs: Math.max(1, options.timeoutMs),
	});
	return scope.run(
		signal =>
			new Promise((resolve, reject) => {
				const child = spawn(command, {
					cwd: options.cwd,
					env: options.env,
					shell: true,
					stdio: ["pipe", "pipe", "pipe"],
				});
				let stdout = "";
				let stderr = "";
				const stop = () => child.kill("SIGTERM");
				signal.addEventListener("abort", stop, { once: true });

				child.stdout.setEncoding("utf8");
				child.stderr.setEncoding("utf8");
				child.stdout.on("data", chunk => {
					stdout += chunk;
					if (stdout.length > 1024 * 1024) stdout = stdout.slice(-1024 * 1024);
				});
				child.stderr.on("data", chunk => {
					stderr += chunk;
					if (stderr.length > 1024 * 1024) stderr = stderr.slice(-1024 * 1024);
				});
				child.on("error", error => {
					signal.removeEventListener("abort", stop);
					reject(error);
				});
				child.on("close", code => {
					signal.removeEventListener("abort", stop);
					resolve({ stdout, stderr, code });
				});
				child.stdin.on("error", (error: NodeJS.ErrnoException) => {
					// Hooks may exit with a decision without reading stdin. Their
					// exit status and stderr remain authoritative in that case.
					if (error.code === "EPIPE") return;
					stop();
					reject(error);
				});
				child.stdin.end(options.input);
			}),
	);
}
