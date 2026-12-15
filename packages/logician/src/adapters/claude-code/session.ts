import type { AgentSessionOptions } from "../../engine/agent/types.ts";
import type { AgentConfig, LLMBackend } from "../../engine/index.ts";
import {
	claudeToolMatcherName,
	createClaudeCodeHookLayer,
} from "./hooks/adapter.ts";
import { createHookEvaluator } from "./hooks/evaluator.ts";
import type { PluginRuntime } from "./runtime.ts";

export interface PluginSessionOptions {
	plugins: PluginRuntime;
	config: () => AgentConfig;
	backend: () => LLMBackend;
	ensureStarted?: ((source: string) => Promise<void>) | undefined;
}

/** Translate plugin protocols into the engine's session integration contracts. */
export function createPluginSessionIntegration(
	options: PluginSessionOptions,
): Pick<AgentSessionOptions, "pluginHookFactory" | "pluginLifecycle"> {
	return {
		pluginHookFactory: context =>
			createClaudeCodeHookLayer({
				runHookEvent: options.plugins.hook,
				enabled: context.enabled,
				evaluateHook: createHookEvaluator({
					config: options.config,
					backend: options.backend,
					tools: () => context.tools,
				}),
				onPermissionRequest: (request, signal) =>
					options.config().onPermissionRequest?.(request, signal) ??
					Promise.resolve("deny"),
				sessionId: context.sessionId,
				transcriptPath: context.transcriptPath,
				cwd: context.cwd,
				getMatcherValue: toolName => {
					const tool = context.tools.find(item => item.name === toolName);
					return (
						tool?.hookAliases?.join("|") || claudeToolMatcherName(toolName)
					);
				},
			}),
		pluginLifecycle: {
			sessionStart: async (context, source) => {
				if (options.ensureStarted) return options.ensureStarted(source);
				await options.plugins.sessionStart({
					source,
					session_id: context.sessionId,
					transcript_path: context.transcriptPath,
					cwd: context.cwd,
				});
			},
			sessionEnd: async (context, reason) => {
				await options.plugins.hook("SessionEnd", {
					session_id: context.sessionId,
					transcript_path: context.transcriptPath,
					cwd: context.cwd,
					reason,
				});
			},
			preCompact: async context => {
				await options.plugins.hook(
					"PreCompact",
					{
						trigger: context.compactionReason ?? "auto",
						matcher_value: context.compactionReason ?? "auto",
						custom_instructions: "",
						session_id: context.sessionId,
						transcript_path: context.transcriptPath,
						cwd: context.cwd,
					},
					{ signal: context.signal },
				);
			},
			postCompact: async context => {
				await options.plugins.hook(
					"PostCompact",
					{
						trigger: context.compactionReason ?? "auto",
						matcher_value: context.compactionReason ?? "auto",
						compact_summary: context.compactionSummary ?? "",
						session_id: context.sessionId,
						transcript_path: context.transcriptPath,
						cwd: context.cwd,
					},
					{ signal: context.signal },
				);
			},
		},
	};
}
