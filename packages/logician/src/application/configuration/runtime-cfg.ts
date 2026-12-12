import { saveConfigPath } from "../../configuration/config-store.ts";
import { resolveRuntimeConfig } from "../../configuration/runtime-config.ts";
import type { InteractionGateway } from "../../features/interactions/interaction-gateway.ts";
import {
	type CfgApproval,
	type CfgHost,
	CfgProtocolHandler,
} from "../../resources/cfg-protocol.ts";

/** Binds live configuration, persistence, and cancellable approval to one runtime. */
export function createRuntimeCfgHandler(options: {
	cwd: string;
	trusted: boolean;
	applyLive: CfgHost["applyLive"];
	liveValues?: CfgHost["liveValues"];
	requestQuestion: InteractionGateway["requestQuestion"];
}): CfgProtocolHandler {
	return new CfgProtocolHandler({
		resolve: () => {
			const resolved = resolveRuntimeConfig(options.cwd, process.env, {
				loadProjectConfig: options.trusted,
			});
			return {
				config: resolved.source as unknown as Record<string, unknown>,
				provenance: resolved.provenance,
			};
		},
		applyLive: patch => options.applyLive(patch),
		liveValues: options.liveValues,
		save: (path, value) => saveConfigPath(path, value),
		approve: async (request, signal) => {
			const change = `${request.path}: ${request.previous} → ${request.value}`;
			const answer = await options.requestQuestion(
				{
					questions: [
						{
							id: "cfg",
							header: request.save ? "Save setting" : "Change setting",
							question: [
								`The agent wants to ${request.save ? "save to your global config" : "change for this session"}:`,
								change,
								...(request.shadowedBy
									? [
											`Note: the ${request.shadowedBy} overrides the saved value in this project.`,
										]
									: []),
							].join("\n"),
							recommended: "deny",
							choices: [
								{ value: "once", label: "Allow" },
								{
									value: "session",
									label: "Allow for this session",
									description: request.save
										? "Also allow later setting changes and saves without asking"
										: "Also allow later session-only setting changes without asking",
								},
								{ value: "deny", label: "Deny" },
							],
						},
					],
				},
				signal,
			);
			return answer === "once" || answer === "session"
				? (answer as CfgApproval)
				: "deny";
		},
	});
}
