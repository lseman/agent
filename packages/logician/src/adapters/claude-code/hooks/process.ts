// Process.
import { spawn } from "node:child_process";
import path from "node:path";
import { CancellationScope } from "../../../engine/lifecycle/cancellation-scope.ts";
import { killProcessTree } from "../../../utilities/process-scope.ts";
import { hookArgv } from "../../hooks/argv.ts";

// ── Shell execution ──────────────────────────────────────────────────────────

export function runShellCommand(
	command: string,
	options: {
		cwd: string;
		env: NodeJS.ProcessEnv;
		input: string;
		timeoutMs: number;
		signal?: AbortSignal | undefined;
		shell?: boolean;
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
				const words = options.shell === false ? hookArgv(command) : [command];
				const executable = words[0];
				if (!executable) throw new Error("Empty hook executable");
				const program =
					options.shell === false && executable.startsWith("~/")
						? path.join(options.env.HOME ?? "", executable.slice(2))
						: executable;
				const child = spawn(program, words.slice(1), {
					cwd: options.cwd,
					env: options.env,
					shell: options.shell !== false,
					stdio: ["pipe", "pipe", "pipe"],
					detached: process.platform !== "win32",
				});
				let stdout = "";
				let stderr = "";
				const stop = () => {
					if (child.pid) killProcessTree(child.pid);
				};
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
