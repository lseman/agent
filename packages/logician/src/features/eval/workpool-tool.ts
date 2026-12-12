// ── workpool tool ────────────────────────────────────────────────────────────
// Batch parallel eval: run multiple code snippets concurrently across kernels.
// Results return in the same order as input items.

import type { Tool, ToolContext, ToolResult } from "../../engine/index.ts";
import {
	EVAL_TIMEOUT_MAX_MS,
	EVAL_TIMEOUT_MIN_MS,
	parseEvaluationRequest,
} from "./eval-request.ts";
import type {
	EvalResult,
	KernelManager,
	KernelManagerConfig,
} from "./kernel-manager.ts";

export interface WorkpoolItem {
	language: "python" | "js";
	code: string;
	timeoutMs?: number;
}

export interface WorkpoolDeps {
	kernel: KernelManager;
	config?: KernelManagerConfig;
}

const MAX_WORKPOOL_ITEMS = 32;

const workpoolSchema = {
	type: "object",
	additionalProperties: false,
	properties: {
		items: {
			type: "array",
			minItems: 1,
			maxItems: MAX_WORKPOOL_ITEMS,
			items: {
				type: "object",
				additionalProperties: false,
				properties: {
					language: {
						type: "string",
						enum: ["python", "js"],
						description: "Execution language.",
					},
					code: {
						type: "string",
						description: "Code to execute.",
					},
					timeout_ms: {
						type: "integer",
						minimum: EVAL_TIMEOUT_MIN_MS,
						maximum: EVAL_TIMEOUT_MAX_MS,
						description: "Timeout in milliseconds.",
					},
				},
				required: ["language", "code"],
			},
			description: "Bounded batch; Python and JavaScript queues overlap.",
		},
	},
	required: ["items"],
} as const;

/**
 * Execute multiple code snippets in parallel across Python/JS kernels.
 *
 * Results are returned in the same order as input items. Each language kernel executes its items sequentially; languages overlap.
 * Language state is shared. A deadline resets that language kernel.
 *
 * Use cases:
 * - Run the same analysis in multiple languages
 * - Execute independent computations concurrently
 * - Test multiple code variants simultaneously
 */
export function createWorkpoolTool(deps: WorkpoolDeps): Tool {
	const timeoutMs = deps.config?.defaultTimeoutMs ?? 30_000;

	return {
		name: "workpool",
		label: "Workpool",
		description:
			"Execute multiple code snippets in parallel across Python/JS kernels. " +
			"Results return in input order. Items share persistent state within each language; " +
			"a deadline resets that language kernel.",
		promptSnippet: "Run multiple evals in parallel",
		promptGuidelines: [
			"Use workpool for independent computations that can run concurrently",
			"Results are ordered by input position, not completion time",
			"Each language runs its items in order; Python and JavaScript queues overlap",
		],
		readOnly: false,
		executionMode: "parallel",
		parameters: workpoolSchema,
		execute: async (
			args: Record<string, unknown>,
			ctx: ToolContext,
		): Promise<ToolResult> => {
			const rawItems = args.items;
			const invalid = (message: string): ToolResult => ({
				content: `Error: ${message}`,
				isError: true,
			});
			if (Object.keys(args).some(key => key !== "items"))
				return invalid("workpool accepts only 'items'.");
			if (
				!Array.isArray(rawItems) ||
				rawItems.length < 1 ||
				rawItems.length > MAX_WORKPOOL_ITEMS
			)
				return invalid(
					`items must contain 1..${MAX_WORKPOOL_ITEMS} evaluations.`,
				);
			const items: WorkpoolItem[] = [];
			for (const [index, raw] of rawItems.entries()) {
				const request = parseEvaluationRequest(raw, {
					defaultTimeoutMs: timeoutMs,
				});
				if (!request.ok) return invalid(`items[${index}]: ${request.error}`);
				items.push(request.value);
			}
			const results: Array<{ index: number; result: EvalResult }> = items.map(
				(_, index) => ({
					index,
					result: {
						status: "error",
						output: "",
						error: "Evaluation aborted before execution",
					},
				}),
			);
			await Promise.all(
				(["python", "js"] as const).map(async language => {
					for (const [index, item] of items.entries()) {
						if (item.language !== language || ctx.signal?.aborted) continue;
						try {
							const result = await deps.kernel.eval({
								language,
								code: item.code,
								timeoutMs: item.timeoutMs,
								signal: ctx.signal,
							});
							results[index] = { index, result };
						} catch (error) {
							results[index] = {
								index,
								result: {
									status: "error",
									output: "",
									error: error instanceof Error ? error.message : String(error),
								},
							};
						}
					}
				}),
			);

			// Format results
			const formatted = results.map((r, i) => {
				const label = items[i]?.language ?? "?";
				if (r.result.status === "success") {
					const output = r.result.output?.trim();
					if (output) {
						return `## Result ${i + 1} (${label}): OK\n\n\`\`\`\n${output}\n\`\`\``;
					}
					return `## Result ${i + 1} (${label}): OK (no output)`;
				}
				const errorMsg = r.result.error ?? "Unknown error";
				return `## Result ${i + 1} (${label}): ${r.result.status.toUpperCase()}\n\n${errorMsg}`;
			});

			const total = results.length;
			const success = results.filter(r => r.result.status === "success").length;
			const failed = results.filter(r => r.result.status !== "success").length;

			return {
				content: formatted.join("\n\n"),
				isError: failed > 0,
				details: {
					results: results.map(r => ({
						status: r.result.status,
						output: r.result.output?.trim(),
						error: r.result.error,
					})),
					total,
					success,
					failed,
				},
			};
		},
	};
}
