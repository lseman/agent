/** Optional file-based heuristic evolution with extension-owned controllers. */
import type { ExtensionAPI } from "../../engine/index.ts";
import { EohController } from "./controller.ts";

export function createHeuristicEvolutionExtension(options: {
	baseUrl: string;
	model: string;
}) {
	return (api: Pick<ExtensionAPI, "registerCommand" | "unload">): void => {
		const controllers = new Map<string, EohController>();
		let closed = false;
		api.registerCommand({
			name: "eoh",
			description: "Evolve a self-evaluating Python heuristic",
			usage: "/eoh <heuristic.py> [generations] | status | stop | best | reset",
			acceptsArgs: true,
			handler: (args, ctx) => {
				if (closed) return "Heuristic evolution extension is unloaded.";
				let controller = controllers.get(ctx.cwd);
				if (!controller) {
					controller = new EohController({
						cwd: ctx.cwd,
						getBaseUrl: () => options.baseUrl,
						getCurrentModel: () => options.model,
						emit: event => {
							if (event.type === "notice")
								ctx.ui.notify(
									event.text,
									event.level === "error" ? "error" : "info",
								);
						},
					});
					controllers.set(ctx.cwd, controller);
				}
				return controller.command(args);
			},
		});
		api.unload = () => {
			closed = true;
			for (const controller of controllers.values()) controller.dispose();
			controllers.clear();
		};
	};
}
