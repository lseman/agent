import { spawn } from "node:child_process";
import {
	getShellConfig,
	getShellEnv,
	killProcessTree,
	trackDetachedChildPid,
	untrackDetachedChildPid,
} from "../../utilities/shell.ts";
import {
	formatTruncationNotice,
	makeUpdateThrottler,
	OutputAccumulator,
} from "../../utilities/truncate.ts";

export interface ProcessCommandResult {
	output: string;
	exitCode: number;
}

/** Executes one explicit user command, independently of model tool permissions. */
export function executeProcessCommand(
	cwd: string,
	command: string,
	options: { signal?: AbortSignal; onUpdate?: (output: string) => void } = {},
): Promise<ProcessCommandResult> {
	if (options.signal?.aborted)
		return Promise.resolve({ output: "Command aborted", exitCode: 130 });
	const { shell, args } = getShellConfig();
	return new Promise((resolve, reject) => {
		const child = spawn(shell, [...args, command], {
			cwd,
			env: getShellEnv(cwd),
			stdio: ["ignore", "pipe", "pipe"],
			detached: process.platform !== "win32",
		});
		if (child.pid && process.platform !== "win32")
			trackDetachedChildPid(child.pid);
		const output = new OutputAccumulator({
			tempFilePrefix: "logician-user-command",
		});
		const update = makeUpdateThrottler();
		output.setSourceStreams(child.stdout, child.stderr);
		let settled = false;
		const cleanup = () => {
			options.signal?.removeEventListener("abort", abort);
			if (child.pid) untrackDetachedChildPid(child.pid);
		};
		const abort = () => {
			if (child.pid) killProcessTree(child.pid);
		};
		const capture = (data: Buffer) => {
			if (settled) return;
			output.append(data);
			if (options.onUpdate)
				update(() => options.onUpdate?.(output.snapshot().content));
		};
		child.stdout?.on("data", capture);
		child.stderr?.on("data", capture);
		child.once("close", async code => {
			if (settled) return;
			settled = true;
			cleanup();
			output.finish();
			try {
				await output.closeTempFile();
				const snapshot = output.snapshot();
				const hint =
					snapshot.truncation.truncated && snapshot.fullOutputPath
						? formatTruncationNotice(`Full output: ${snapshot.fullOutputPath}`)
						: "";
				const cancelled = options.signal?.aborted;
				resolve({
					output:
						(snapshot.content || "(no output)") +
						hint +
						(cancelled ? "\nCommand aborted" : ""),
					exitCode: cancelled ? 130 : (code ?? 1),
				});
			} catch (error) {
				reject(error);
			}
		});
		child.once("error", error => {
			if (settled) return;
			settled = true;
			cleanup();
			output.finish();
			void output.closeTempFile().then(() => reject(error), reject);
		});
		if (options.signal?.aborted) abort();
		else options.signal?.addEventListener("abort", abort, { once: true });
	});
}

/** Runtime-owned commands participate in interruption and shutdown admission. */
export class ProcessCommands {
	private closed = false;
	private readonly runs = new Map<
		AbortController,
		Promise<ProcessCommandResult>
	>();
	constructor(private readonly cwd: string) {}
	isActive(): boolean {
		return this.runs.size > 0;
	}
	closeAdmission(): void {
		this.closed = true;
	}
	async cancel(): Promise<void> {
		const runs = [...this.runs];
		for (const [controller] of runs) controller.abort();
		await Promise.allSettled(runs.map(([, work]) => work));
	}
	async execute(command: string): Promise<ProcessCommandResult> {
		if (this.closed)
			throw new Error("Runtime has stopped accepting shell commands");
		const controller = new AbortController();
		const work = Promise.resolve().then(() =>
			executeProcessCommand(this.cwd, command, { signal: controller.signal }),
		);
		this.runs.set(controller, work);
		try {
			return await work;
		} finally {
			this.runs.delete(controller);
		}
	}
}
