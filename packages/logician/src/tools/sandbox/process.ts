import type { ChildProcess } from "node:child_process";
import type { Tool } from "../../engine/index.ts";
import {
	killProcessTree,
	trackDetachedChildPid,
	untrackDetachedChildPid,
} from "../../utilities/shell.ts";
import {
	formatTruncationNotice,
	makeUpdateThrottler,
	OutputAccumulator,
	type TruncationResult,
} from "../../utilities/truncate.ts";

export interface ChildRunOutcome {
	content: string;
	exitCode: number | null;
	signal: string | null;
	status: "completed" | "failed" | "timed_out" | "aborted";
	truncation?: TruncationResult;
	fullOutputPath?: string;
}

/** Collects a detached sandbox or explicit host process with one cleanup owner. */
export function runChildAndCollect(
	child: ChildProcess,
	ctx: Parameters<Tool["execute"]>[1],
	timeoutSeconds: number | undefined,
	tempFilePrefix: string,
	errorPrefix: string,
): Promise<ChildRunOutcome> {
	const output = new OutputAccumulator({ tempFilePrefix });
	output.setSourceStreams(child.stdout, child.stderr);
	const update = makeUpdateThrottler();
	if (child.pid && process.platform !== "win32")
		trackDetachedChildPid(child.pid);
	return new Promise(resolve => {
		let settled = false;
		let timedOut = false;
		let timeoutHandle: NodeJS.Timeout | undefined;
		const abort = () => {
			if (child.pid) killProcessTree(child.pid);
		};
		const cleanup = () => {
			if (timeoutHandle) clearTimeout(timeoutHandle);
			ctx.signal?.removeEventListener("abort", abort);
			if (child.pid) untrackDetachedChildPid(child.pid);
		};
		const capture = (data: Buffer) => {
			if (settled) return;
			output.append(data);
			if (ctx.onUpdate) update(() => ctx.onUpdate?.(output.snapshot().content));
		};
		child.stdout?.on("data", capture);
		child.stderr?.on("data", capture);
		const finish = async (
			exitCode: number | null,
			signal: string | null,
			error?: Error,
		) => {
			if (settled) return;
			settled = true;
			cleanup();
			output.finish();
			try {
				await output.closeTempFile();
				const snapshot = output.snapshot();
				const truncated = snapshot.truncation.truncated;
				const hint =
					truncated && snapshot.fullOutputPath
						? formatTruncationNotice(`Full output: ${snapshot.fullOutputPath}`)
						: "";
				resolve({
					content:
						(error
							? `${errorPrefix}: ${error.message}`
							: snapshot.content || "(no output)") + hint,
					exitCode,
					signal,
					status: error
						? "failed"
						: timedOut
							? "timed_out"
							: ctx.signal?.aborted
								? "aborted"
								: exitCode === 0
									? "completed"
									: "failed",
					...(truncated ? { truncation: snapshot.truncation } : {}),
					...(snapshot.fullOutputPath
						? { fullOutputPath: snapshot.fullOutputPath }
						: {}),
				});
			} catch (captureError) {
				resolve({
					content: `${errorPrefix}: Failed to persist output: ${String(captureError)}`,
					exitCode,
					signal,
					status: "failed",
				});
			}
		};
		child.once("error", error => {
			void finish(null, null, error);
		});
		child.once("close", (code, signal) => {
			void finish(code, signal);
		});
		if (ctx.signal?.aborted) abort();
		else ctx.signal?.addEventListener("abort", abort, { once: true });
		if (timeoutSeconds && timeoutSeconds > 0)
			timeoutHandle = setTimeout(() => {
				timedOut = true;
				abort();
			}, timeoutSeconds * 1000);
	});
}
