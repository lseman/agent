import {
	type ArtifactSource,
	resolveArtifactManager,
} from "../../resources/artifact-manager.ts";
import { withToolCleanup } from "../../utilities/tool-cleanup.ts";
// ── eval tool ────────────────────────────────────────────────────────────────
// Persistent code execution in Python or JS kernels.
// State survives across calls: imports, variables, and computed data persist.

import type { Tool, ToolContext, ToolResult } from "../../engine/index.ts";
import { retainToolOutput } from "../../resources/tool-output.ts";
import { truncateHead } from "../../utilities/truncate.ts";
import {
	EVAL_TIMEOUT_MAX_MS,
	EVAL_TIMEOUT_MIN_MS,
	parseEvaluationRequest,
} from "./eval-request.ts";
import type { KernelManager, KernelManagerConfig } from "./kernel-manager.ts";

export interface EvalToolDeps {
	kernel: KernelManager;
	artifacts?: ArtifactSource;
	config?: KernelManagerConfig;
}

const evalSchema = {
	type: "object",
	additionalProperties: false,
	properties: {
		language: {
			type: "string",
			enum: ["python", "js"],
			description: "Execution language: python or js.",
		},
		code: {
			type: "string",
			description:
				"Code to execute. State persists across calls within a session.",
		},
		timeout_ms: {
			type: "integer",
			minimum: EVAL_TIMEOUT_MIN_MS,
			maximum: EVAL_TIMEOUT_MAX_MS,
			description: "Timeout in milliseconds (default: 30000).",
		},
		reset: {
			type: "boolean",
			description: "Reset kernel state before execution (clears variables).",
		},
	},
	required: ["language", "code"],
} as const;

/**
 * Execute code in a persistent Python or JS kernel.
 *
 * Python kernel: imports, variables, and functions persist across calls.
 * JS kernel: Bun/Node globals and eval scope persist across calls.
 *
 * Use cases:
 * - Data processing with libraries (pandas, numpy, etc.)
 * - Iterative computation without re-importing
 * - Running scripts that need shared state
 * - Testing code snippets before deploying
 */
export function createEvalTool(deps: EvalToolDeps): Tool {
	const timeoutMs = deps.config?.defaultTimeoutMs ?? 30_000;

	return withToolCleanup({
		name: "eval",
		label: "Eval",
		description:
			"Execute code in a persistent Python or JS kernel. State persists across calls — imports, " +
			"variables, and computed data carry forward. Use reset=true to clear state. In JS, await tools.call(name, args) invokes an enabled tool through normal permissions and returns {content, isError}. Use search_tools first to discover names and schemas. Nested calls are serialized and limited to 100 per evaluation; recursive kernel calls are rejected.",
		promptSnippet: "Execute Python or JS code in persistent kernel",
		promptGuidelines: [
			"Use eval for iterative computation where state matters",
			"Python: import libraries once, reuse across calls",
			"JS: Bun globals persist; use for Node/Bun scripts",
			"Set timeout_ms for long-running computations",
			"Use reset=true to start fresh if state is corrupted",
		],
		readOnly: false,
		executionMode: "sequential",
		parameters: evalSchema,
		execute: async (
			args: Record<string, unknown>,
			ctx: ToolContext,
		): Promise<string | ToolResult> => {
			const request = parseEvaluationRequest(args, {
				defaultTimeoutMs: timeoutMs,
				allowReset: true,
			});
			if (!request.ok)
				return { content: `Error: ${request.error}`, isError: true };
			const { language, code, timeoutMs: timeout, reset } = request.value;

			const callTool = ctx.callTool;
			const artifacts = resolveArtifactManager(deps.artifacts);
			const result = await deps.kernel.eval({
				language,
				code,
				timeoutMs: timeout,
				signal: ctx.signal,
				reset,
				callTool: callTool
					? (name, args) => callTool(name, args, ctx.signal)
					: undefined,
			});

			const output = result.output?.trim();
			const error = result.error;

			if (result.status === "timeout") {
				return {
					content: `[timeout]\n${error ?? `Execution timed out after ${timeout}ms`}`,
					isError: true,
				};
			}

			if (result.status === "error") {
				return {
					content: `[error]\n${error ?? "Unknown error"}`,
					isError: true,
				};
			}

			if (output) {
				const preview = truncateHead(output, {
					maxLines: 200,
					maxBytes: 16 * 1024,
				});
				if (!preview.truncated) return output;
				try {
					const resource = await retainToolOutput(artifacts, output, "eval");
					if (resource)
						return {
							content: `${preview.content}\n\nOutput truncated. Read ${resource.uri} with offset/limit for the full result.`,
							details: { resource },
						};
				} catch {
					// Preserve successful computation when optional artifact storage is unavailable.
				}
				return `${preview.content}\n\nOutput truncated; full output could not be saved. Rerun with a smaller printed result.`;
			}

			return "(completed with no output)";
		},
	});
}
