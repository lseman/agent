/** Opt-in document retrieval extension; never registered by the coding runtime. */
import type { ExtensionAPI, RegisteredTool } from "../../engine/index.ts";
import { rag_tools } from "./index.ts";

export default function documentRetrieval(
	api: Pick<ExtensionAPI, "registerTool">,
): void {
	for (const tool of rag_tools) {
		api.registerTool({
			name: tool.name,
			label: tool.label,
			description: tool.description,
			readOnly: tool.readOnly === true,
			parameters: tool.parameters as unknown as RegisteredTool["parameters"],
			execute: async (_id, args, ctx) => {
				ctx.signal?.throwIfAborted();
				const result = await tool.execute(args, {
					cwd: ctx.cwd,
					signal: ctx.signal,
				});
				ctx.signal?.throwIfAborted();
				return typeof result === "string" ? { content: result } : result;
			},
		});
	}
}
