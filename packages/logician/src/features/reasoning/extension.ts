/** Explicit advanced reasoning, activated by a native extension. */
import type { ExtensionAPI, LLMBackend } from "../../engine/index.ts";
import type { ReasonerConfig } from "./base.ts";
import { get_reasoner, getReasonerIds, getReasonerMeta } from "./registry.ts";

export interface ReasoningExtensionOptions {
	backend: LLMBackend;
	strategy?: string;
	config?: Omit<ReasonerConfig, "signal">;
}

export function createReasoningExtension(options: ReasoningExtensionOptions) {
	return (api: Pick<ExtensionAPI, "registerTool">): void => {
		api.registerTool({
			name: "reason",
			readOnly: true,
			description:
				"Analyze a question with an optional multi-request reasoning strategy. Output is advisory; verify it with coding tools before acting.",
			parameters: {
				type: "object",
				properties: {
					query: { type: "string", description: "Question to analyze." },
					strategy: {
						type: "string",
						description: `Strategy ID: ${getReasonerIds()
							.filter(id => id !== "none")
							.join(", ")}. Defaults to the extension's configured strategy.`,
					},
				},
				required: ["query"],
			},
			execute: async (_id, args, ctx) => {
				ctx.signal?.throwIfAborted();
				if (typeof args.query !== "string" || !args.query.trim())
					return {
						content: "reason requires a non-empty query.",
						isError: true,
					};
				const strategy =
					typeof args.strategy === "string"
						? args.strategy.trim().toLowerCase()
						: (options.strategy ?? "reflexion");
				const meta = getReasonerMeta(strategy);
				if (!meta || strategy === "none")
					return {
						content: `Unknown reasoning strategy: ${strategy}.`,
						isError: true,
					};
				const reasoner = get_reasoner(strategy, options.backend, {
					...meta.defaultConfig,
					...options.config,
					signal: ctx.signal,
				});
				const trace = await reasoner.solve(args.query);
				ctx.signal?.throwIfAborted();
				return { content: JSON.stringify(trace), details: { strategy } };
			},
		});
	};
}
