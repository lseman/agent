/** Separate model experiments with extension-owned configuration and kernels. */
import type { ExtensionAPI, RegisteredTool } from "../../engine/index.ts";
import type { CompletionConfig } from "./completion-request.ts";
import { createCompletionTool } from "./completion-tool.ts";
import type { KernelManagerConfig } from "./kernel-manager.ts";
import { SessionKernels } from "./session-kernels.ts";
import { createWaitTool } from "./wait-tool.ts";

export function createCompletionExtension(
	options: KernelManagerConfig &
		CompletionConfig & { cwd: string; baseUrl: string; model: string },
) {
	return (
		api: Pick<ExtensionAPI, "registerTool" | "unload" | "events">,
	): void => {
		const kernels = new SessionKernels(options, "");
		let closed = false;
		for (const tool of [
			createCompletionTool({ kernel: kernels, config: options }),
			createWaitTool({ kernel: kernels }),
		]) {
			api.registerTool({
				name: tool.name,
				label: tool.label,
				description: tool.description,
				readOnly: true,
				parameters: tool.parameters as unknown as RegisteredTool["parameters"],
				execute: async (_id, args, ctx) => {
					if (closed)
						return {
							content: "Model experiments extension is unloaded.",
							isError: true,
						};
					ctx.signal?.throwIfAborted();
					kernels.use(ctx.sessionId);
					const result = await tool.execute(args, {
						cwd: ctx.cwd,
						signal: ctx.signal,
					});
					return typeof result === "string"
						? { content: result, isError: result.startsWith("Error:") }
						: result;
				},
			});
		}
		api.unload = () => {
			closed = true;
			void kernels
				.stop()
				.catch(error =>
					api.events.emit("completion_cleanup_error", String(error)),
				);
		};
	};
}
