import { withToolCleanup } from "../utilities/tool-cleanup.ts";
// ── sandbox tool ────────────────────────────────────────────────────────────────
// Execute commands inside a Bubblewrap-isolated sandbox (Linux only).
// Fails closed when isolation is requested but Bubblewrap is unavailable.

import { constants, access as fsAccess } from "node:fs/promises";

import type { Tool, ToolResult } from "../engine/index.ts";
import {
	assertSandboxProfile,
	type SandboxProfile,
} from "./sandbox/isolation.ts";

export {
	assertSandboxProfile,
	buildBwrapCommand,
	type SandboxProfile,
} from "./sandbox/isolation.ts";

import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "../utilities/truncate.ts";

import { executeSandboxed } from "./sandbox/execution.ts";

export { detectBwrap } from "./sandbox/detection.ts";
export type { SandboxDetails, SandboxRunResult } from "./sandbox/execution.ts";

// ── Session default profile ─────────────────────────────────────────────────
// Cycled by the UI (Ctrl+K). Tool arguments cannot weaken this user-controlled
// policy.
let _defaultProfile: SandboxProfile = "code";

export function getDefaultSandboxProfile(): SandboxProfile {
	return _defaultProfile;
}

export function setDefaultSandboxProfile(profile: SandboxProfile): void {
	assertSandboxProfile(profile);
	_defaultProfile = profile;
}

// ── Schema ─────────────────────────────────────────────────────────────────────

const SANDBOX_TIMEOUT_GRACE_MS = 30_000;
const MAX_SANDBOX_TIMEOUT_SECONDS =
	(2_147_483_647 - SANDBOX_TIMEOUT_GRACE_MS) / 1000;

function sandboxTimeoutSeconds(raw: unknown): number | undefined {
	if (raw === undefined) return 60;
	return typeof raw === "number" &&
		Number.isFinite(raw) &&
		raw >= 0.001 &&
		raw <= MAX_SANDBOX_TIMEOUT_SECONDS
		? raw
		: undefined;
}

const sandboxSchema = {
	type: "object",
	properties: {
		command: {
			type: "string",
			description: "Shell command to execute inside the sandbox",
		},
		timeout: {
			type: "number",
			description: "Timeout in seconds (default: 60)",
			minimum: 0.001,
			maximum: MAX_SANDBOX_TIMEOUT_SECONDS,
		},
	},
	required: ["command"],
} as const;

// ── Tool ───────────────────────────────────────────────────────────────────────

/** Session-owned policy accessor; model arguments cannot override it. */
export function createSandboxTool(
	getProfile: () => SandboxProfile = getDefaultSandboxProfile,
): Tool {
	return withToolCleanup({
		name: "sandbox",
		executionMode: "sequential",
		label: "Sandbox",
		description:
			"Execute a command under the session's user-controlled sandbox policy. Isolation fails closed when Bubblewrap is unavailable. " +
			"Profiles: none (no isolation), code (read-only host fs, writable /tmp, no network), full (code + namespaces). " +
			`Output truncated to ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB.`,
		promptSnippet:
			"Execute shell commands in a Bubblewrap-isolated sandbox with configurable isolation profiles",
		parameters: sandboxSchema,
		prepareArguments: (raw: unknown): Record<string, unknown> => {
			if (typeof raw === "string") return { command: raw };
			if (!raw || typeof raw !== "object") return {};
			const args = raw as Record<string, unknown>;
			if (args.command === undefined && args.cmd !== undefined) {
				return { ...args, command: args.cmd };
			}
			return args;
		},
		resolveTimeoutMs: (args: Record<string, unknown>) => {
			const timeout = sandboxTimeoutSeconds(args.timeout);
			return timeout === undefined
				? undefined
				: Math.ceil(timeout * 1000) + SANDBOX_TIMEOUT_GRACE_MS;
		},
		execute: async (
			args: Record<string, unknown>,
			ctx: Parameters<Tool["execute"]>[1],
		): Promise<string | ToolResult> => {
			const cmd = args.command;
			if (!cmd || typeof cmd !== "string") {
				return { content: "Error: command is required.", isError: true };
			}

			const profile = getProfile();
			assertSandboxProfile(profile);
			const timeout = sandboxTimeoutSeconds(args.timeout);
			if (timeout === undefined)
				return {
					content: `Error: timeout must be a number between 0.001 and ${MAX_SANDBOX_TIMEOUT_SECONDS} seconds.`,
					isError: true,
				};
			ctx.signal?.throwIfAborted();
			const cwd = ctx.cwd || process.cwd();

			// Validate cwd exists
			try {
				await fsAccess(cwd, constants.F_OK);
			} catch {
				return {
					content: `Error: Working directory does not exist: ${cwd}`,
					isError: true,
				};
			}

			const result = await executeSandboxed(cmd, profile, cwd, timeout, ctx);

			// Append status info
			let content = result.content;
			if (result.status === "timed_out") {
				content += `\n\n[Command timed out after ${timeout} seconds]`;
			} else if (result.status === "aborted") {
				content += "\n\n[Command aborted]";
			} else if (result.signal !== null) {
				content += `\n\n[Command terminated by signal ${result.signal}]`;
			} else if (result.exitCode !== null && result.exitCode !== 0) {
				content += `\n\n[Command exited with code ${result.exitCode}]`;
			}

			return {
				content,
				isError: result.status !== "completed",
				details: {
					...result.details,
					exitCode: result.exitCode,
					signal: result.signal,
					status: result.status,
				},
			};
		},
	});
}

export const sandbox = createSandboxTool();
