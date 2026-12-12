/** Optional experiment workflow, independent of the coding TUI. */

import type { ExtensionAPI, RegisteredTool } from "../../engine/index.ts";
import { AutoresearchSession } from "./session.ts";
import { createAutoresearchTools } from "./tools.ts";

export function createAutoresearchExtension(options: { cwd: string }) {
	return (
		api: Pick<
			ExtensionAPI,
			"registerTool" | "registerCommand" | "on" | "unload"
		>,
	): void => {
		const session = new AutoresearchSession(options.cwd);
		session.reload();
		let closed = false;
		for (const tool of createAutoresearchTools(session)) {
			api.registerTool({
				name: tool.name,
				label: tool.label,
				description: tool.description,
				parameters: tool.parameters as unknown as RegisteredTool["parameters"],
				execute: async (_id, args, ctx) => {
					if (closed)
						return {
							content: "Autoresearch extension is unloaded.",
							isError: true,
						};
					ctx.signal?.throwIfAborted();
					const result = await tool.execute(args, {
						cwd: options.cwd,
						signal: ctx.signal,
					});
					return typeof result === "string" ? { content: result } : result;
				},
			});
		}
		api.registerCommand({
			name: "autoresearch",
			description: "Manage an explicit experiment workflow",
			usage: "/autoresearch [off|clear|export|<goal>]",
			acceptsArgs: true,
			handler: async args => {
				if (closed) return "Autoresearch extension is unloaded.";
				const result = await session.handleCommand(args);
				return { message: result.message, submitAsPrompt: result.injectAsTurn };
			},
		});
		const removeStart = api.on("agent_start", () => session.onAgentStart());
		const removeEnd = api.on("agent_end", () => session.onAgentEnd());
		api.unload = () => {
			closed = true;
			removeStart();
			removeEnd();
			session.shutdown();
		};
	};
}
