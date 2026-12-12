import { spawn } from "node:child_process";
import { rm as fsRm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Tool } from "../../engine/index.ts";
import { getShellConfig, getShellEnv } from "../../utilities/shell.ts";
import type { TruncationResult } from "../../utilities/truncate.ts";
import { detectBwrap } from "./detection.ts";
import {
	buildBwrapCommand,
	type SandboxProfile,
	sandboxEnvironment,
} from "./isolation.ts";
import { type ChildRunOutcome, runChildAndCollect } from "./process.ts";

export interface SandboxDetails {
	/** Absent for explicit host execution, which does not probe Bubblewrap. */
	bwrapAvailable?: boolean;
	bwrapPath?: string | null;
	profile: SandboxProfile;
	truncation?: TruncationResult;
	fullOutputPath?: string;
}

export interface SandboxRunResult {
	content: string;
	exitCode: number | null;
	signal: string | null;
	status: "completed" | "failed" | "timed_out" | "aborted";
	details: SandboxDetails;
}

// ── Execution ──────────────────────────────────────────────────────────────────

export async function executeSandboxed(
	command: string,
	profile: SandboxProfile,
	cwd: string,
	timeout: number | undefined,
	ctx: Parameters<Tool["execute"]>[1],
): Promise<SandboxRunResult> {
	ctx.signal?.throwIfAborted();
	if (profile === "none") {
		const outcome = await executeFallback(command, cwd, timeout, ctx);
		return {
			content: outcome.content,
			exitCode: outcome.exitCode,
			signal: outcome.signal,
			status: outcome.status,
			details: {
				profile,
				...(outcome.truncation ? { truncation: outcome.truncation } : {}),
				...(outcome.fullOutputPath
					? { fullOutputPath: outcome.fullOutputPath }
					: {}),
			},
		};
	}

	const bwrap = await detectBwrap(undefined, ctx.signal);
	if (!bwrap.available || !bwrap.path) {
		return {
			content:
				"Sandbox isolation is unavailable. Install Bubblewrap on Linux or explicitly select the user-controlled 'none' profile to run on the host.",
			exitCode: null,
			signal: null,
			status: "failed",
			details: {
				bwrapAvailable: false,
				bwrapPath: bwrap.path,
				profile,
			},
		};
	}
	const bwrapPath = bwrap.path;

	const sandboxTmpdir = await mkdtemp(path.join(tmpdir(), "logician-sandbox-"));
	try {
		// Create sandbox directory structure
		const { mkdir } = await import("node:fs/promises");
		await mkdir(path.join(sandboxTmpdir, "home"), { recursive: true });

		const bwrapArgs = buildBwrapCommand(command, profile, cwd, sandboxTmpdir);

		ctx.signal?.throwIfAborted();
		const child = spawn(bwrapPath, bwrapArgs, {
			detached: true,
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: sandboxEnvironment(cwd),
		});
		const outcome = await runChildAndCollect(
			child,
			ctx,
			timeout,
			"logician-sandbox",
			"Sandbox error",
		);
		return {
			content: outcome.content,
			exitCode: outcome.exitCode,
			signal: outcome.signal,
			status: outcome.status,
			details: {
				bwrapAvailable: true,
				bwrapPath: bwrap.path,
				profile,
				...(outcome.truncation ? { truncation: outcome.truncation } : {}),
				...(outcome.fullOutputPath
					? { fullOutputPath: outcome.fullOutputPath }
					: {}),
			},
		};
	} finally {
		// Cleanup sandbox directory
		try {
			await fsRm(sandboxTmpdir, { recursive: true, force: true });
		} catch {
			// Cleanup best-effort
		}
	}
}

async function executeFallback(
	command: string,
	cwd: string,
	timeout: number | undefined,
	ctx: Parameters<Tool["execute"]>[1],
): Promise<ChildRunOutcome> {
	const { shell, args: shellArgs } = getShellConfig();
	const child = spawn(shell, [...shellArgs, command], {
		cwd,
		stdio: ["ignore", "pipe", "pipe"],
		env: getShellEnv(cwd),
		detached: process.platform !== "win32",
	});
	return runChildAndCollect(
		child,
		ctx,
		timeout,
		"logician-sandbox-fallback",
		"Sandbox fallback error",
	);
}
