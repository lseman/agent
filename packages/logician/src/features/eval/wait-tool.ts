// ── wait tool ────────────────────────────────────────────────────────────────
// Wait for pending completion handles to resolve.
// Polls the kernel's persistent completion registry for results.

import type { Tool, ToolContext } from "../../engine/index.ts";
import { buildWaitKernelCode } from "./completion-kernel.ts";
import type { KernelManager, KernelManagerConfig } from "./kernel-manager.ts";

export interface WaitToolDeps {
	kernel: KernelManager;
	config?: KernelManagerConfig;
}

const waitSchema = {
	type: "object",
	properties: {
		handles: {
			type: "array",
			items: { type: "string" },
			description:
				"Completion handles to wait for. Use handles returned from the completion tool.",
		},
		consume: {
			type: "boolean",
			description:
				"Release requested results after returning them. Defaults to false.",
		},
		timeout_ms: {
			type: "integer",
			minimum: 0,
			maximum: 2_147_482_647,
			description: "Maximum wait time in milliseconds. Defaults to 30000.",
		},
	},
	required: ["handles"],
} as const;

/**
 * Wait for pending completion handles to resolve.
 *
 * Polls the kernel's persistent completion registry. Returns results
 * for each handle in the same order as input.
 */
export function createWaitTool(deps: WaitToolDeps): Tool {
	return {
		name: "wait",
		label: "Wait",
		description:
			"Wait for pending completion handles to resolve. " +
			"Polls the kernel's completion registry and returns results " +
			"in the same order as input handles.",
		promptSnippet: "wait(handles=['omp_xxxxx'])",
		promptGuidelines: [
			"Pass completion handles from the completion tool output",
			"Results return in input order",
			"Timed-out handles show status: 'timeout'",
			"Set consume=true when retrieved results are no longer needed",
		],
		readOnly: true,
		executionMode: "sequential",
		parameters: waitSchema,
		execute: async (
			args: Record<string, unknown>,
			ctx: ToolContext,
		): Promise<string> => {
			if (
				Object.keys(args).some(
					key => !["handles", "timeout_ms", "consume"].includes(key),
				)
			)
				return "Error: wait accepts only handles, timeout_ms, and consume.";
			if (args.consume !== undefined && typeof args.consume !== "boolean")
				return "Error: consume must be a boolean.";
			const handles = args.handles;
			const timeoutMs = args.timeout_ms ?? 30_000;
			if (
				!Array.isArray(handles) ||
				!handles.length ||
				handles.some(handle => typeof handle !== "string" || !handle.trim())
			)
				return "Error: handles must be a non-empty array of handle IDs.";
			if (
				typeof timeoutMs !== "number" ||
				!Number.isSafeInteger(timeoutMs) ||
				timeoutMs < 0 ||
				timeoutMs > 2_147_482_647
			)
				return "Error: timeout_ms must be an integer from 0 to 2147482647.";

			const code = buildWaitKernelCode(
				handles,
				timeoutMs,
				args.consume === true,
			);
			// Allow the polling loop to report per-handle timeouts before its deadline.
			const result = await deps.kernel.eval({
				language: "js",
				code,
				timeoutMs: timeoutMs + 1000,
				signal: ctx.signal,
			});

			if (result.status === "success") {
				try {
					const parsed = JSON.parse(result.output);
					return JSON.stringify(parsed, null, 2);
				} catch {
					return result.output;
				}
			}

			return `Error: ${result.error ?? "Unknown error"}`;
		},
	};
}
