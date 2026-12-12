import { resolveAgentSettings } from "../../configuration/agent-settings.ts";
import { createSystemMessage } from "../../providers/messages.ts";
import { runCancellableHook } from "../hooks.ts";
import { withSystemPrompt } from "../messages.ts";
import { createToolRegistry } from "../tools/registry.ts";
import type { TurnContext } from "./index.ts";

// Preparation only owns refreshed wiring and canonical context. Policy and
// continuation decisions stay in the phase coordinator.
type PreparationContext = Pick<
	TurnContext,
	| "config"
	| "context"
	| "settings"
	| "messages"
	| "registry"
	| "cache"
	| "appendOnlyContext"
	| "turn"
	| "iteration"
	| "contextWasCompacted"
>;

/**
 * Mid-run config refresh (model cycling, permission changes) plus the host's
 * prepareNextTurn hook, which may replace the canonical messages.
 */
export async function prepareTurnContext(
	ctx: PreparationContext,
): Promise<void> {
	const refreshedConfig = ctx.config.refreshNextTurnConfig
		? await runCancellableHook(
				"refresh next turn config",
				ctx.config.signal,
				signal => ctx.config.refreshNextTurnConfig?.(signal),
			)
		: undefined;
	if (ctx.config.signal?.aborted) return;
	if (refreshedConfig) {
		Object.assign(ctx.config, refreshedConfig);
		ctx.settings = resolveAgentSettings(ctx.config);
		if ("systemPrompt" in refreshedConfig) {
			ctx.context.systemPrompt = refreshedConfig.systemPrompt;
			ctx.messages = [
				createSystemMessage(
					refreshedConfig.systemPrompt ?? "You are a helpful assistant.",
				),
				...ctx.messages.filter(message => message.role !== "system"),
			];
		}
		if (refreshedConfig.tools !== undefined) {
			ctx.context.tools = refreshedConfig.tools;
		}
		ctx.registry = createToolRegistry(
			ctx.context,
			ctx.config,
			ctx.cache,
			ctx.context.tools ?? ctx.config.tools ?? [],
			ctx.registry,
		);
		// Model/system prompt changed — invalidate the append-only context.
		ctx.appendOnlyContext.reset();
	}

	if (!ctx.config.hooks?.prepareNextTurn) return;
	const prepareResult = await runCancellableHook(
		"prepareNextTurn",
		ctx.config.signal,
		hookSignal =>
			ctx.config.hooks?.prepareNextTurn?.(
				{
					messages: ctx.messages,
					iteration: ctx.iteration,
					hadToolCalls: (ctx.turn.toolCalls?.length ?? 0) > 0,
				},
				hookSignal,
			),
	);
	const prepared = prepareResult?.messages;
	if (prepared) {
		ctx.messages = prepared;
		if (prepareResult.compacted) {
			ctx.messages = withSystemPrompt(ctx.context.systemPrompt, ctx.messages);
			ctx.contextWasCompacted = true;
			await ctx.config.onContextCompacted?.(ctx.messages);
		}
	}
}
