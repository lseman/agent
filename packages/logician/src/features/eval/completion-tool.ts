// ── completion tool ──────────────────────────────────────────────────────────
// Make model completion calls via the JS kernel's fetch().
// Results persist in the kernel's module scope for follow-up.

import type { Tool, ToolContext } from "../../engine/index.ts";
import { buildCompletionKernelCode } from "./completion-kernel.ts";
import {
	type CompletionConfig,
	parseCompletionRequest,
} from "./completion-request.ts";
import type { KernelManager, KernelManagerConfig } from "./kernel-manager.ts";

export interface CompletionToolDeps {
	kernel: KernelManager;
	config?: KernelManagerConfig & CompletionConfig;
	getConfig?: () => CompletionConfig;
}

const completionSchema = {
	type: "object",
	properties: {
		prompt: {
			type: "string",
			description:
				"The prompt text to send to the model. " +
				"Use system: and user: prefixes to structure multi-turn prompts.",
		},
		model: {
			type: "string",
			description:
				"Model identifier (overrides the runtime's default model when set).",
		},
		temperature: {
			type: "number",
			minimum: 0,
			maximum: 2,
			description:
				"Sampling temperature (0.0–2.0). Defaults to runtime config.",
		},
		max_tokens: {
			type: "integer",
			minimum: 1,
			description: "Maximum output tokens. Defaults to runtime config.",
		},
		schema: {
			type: "object",
			description:
				"Enable JSON parsing of the response text. The wait result reports " +
				"parsed or parse_failed; schema constraints are not enforced.",
		},
	},
	required: ["prompt"],
} as const;

/**
 * Execute a model completion call via the JS kernel's fetch().
 *
 * Results are stored in the kernel's persistent module scope,
 * accessible to other tools (e.g. wait).
 */
export function createCompletionTool(deps: CompletionToolDeps): Tool {
	return {
		name: "completion",
		label: "Completion",
		description:
			"Make a model completion call via the JS kernel's fetch(). " +
			"Use prompt structure: 'system: ...\\nuser: ...' for multi-turn. " +
			"Results persist in kernel scope for use with the wait tool.",
		promptSnippet: "completion(prompt='What is 2+2?', model='gpt-4o')",
		promptGuidelines: [
			"Use system: and user: prefixes for multi-turn prompts",
			"Use schema to enable JSON parse-status reporting",
			"Results are stored in kernel scope — use wait() to retrieve",
		],
		readOnly: true,
		executionMode: "sequential",
		parameters: completionSchema,
		execute: async (
			args: Record<string, unknown>,
			ctx: ToolContext,
		): Promise<string> => {
			const parsed = parseCompletionRequest(args);
			if (!parsed.ok) return `Error: completion ${parsed.error}`;

			const handleId = `omp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

			const code = buildCompletionKernelCode(
				parsed.value,
				deps.getConfig?.() ?? deps.config,
				handleId,
			);

			const result = await deps.kernel.eval({
				language: "js",
				code,
				timeoutMs: 30_000,
				signal: ctx.signal,
			});

			if (result.status === "success") {
				return `Completion started. Handle: ${handleId}\nOutput: ${result.output.trim()}`;
			}

			return `Error: ${result.error ?? "Unknown error"}`;
		},
	};
}
