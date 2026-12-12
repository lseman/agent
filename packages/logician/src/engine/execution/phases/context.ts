// Context.

import { resolveModelContextWindow } from "../../configuration/models.ts";
import { toMessages } from "../../context/compaction/engine/index.ts";
import type {
	AgentMessage,
	CompactableMessage,
} from "../../contracts/messages.ts";
import { estimateChatPayloadTokens } from "../../providers/messages.ts";
import { compactLoopContext } from "../context/compaction.ts";
import { withSystemPrompt } from "../messages.ts";
import { checkRunAbort } from "./outcomes.ts";
import { intervene } from "./support.ts";
import { CONTINUE, type PhaseOutcome, type TurnContext } from "./types.ts";

/**
 * Context budget: report usage for the turn and compact immediately when the
 * output guard declares the effective window exhausted.
 */
export async function manageContextBudget(
	ctx: TurnContext,
): Promise<PhaseOutcome> {
	// The final usage-only SSE chunk is optional and many local providers
	// omit it. Prefer the provider-reported total when present; only fall
	// back to estimating the serialized conversation (an expensive
	// full-history pass) when the provider reported nothing.
	const response = ctx.turn.response;
	const reportedTokens = response?.usage?.totalTokens ?? 0;
	const contextTokens =
		reportedTokens > 0
			? reportedTokens
			: await estimateChatPayloadTokens(
					ctx.messages,
					ctx.registry.toToolDefinitions(),
					ctx.tokenEncoding,
				);
	// The effective window follows the active model: the per-model cap when
	// configured for it (model cycling mutates config mid-run), otherwise
	// the global setting.
	const effectiveContextWindow = resolveModelContextWindow(
		ctx.config.models,
		ctx.config.model,
		ctx.config.contextWindowTokens,
	);
	await ctx.emit({
		type: "context_update",
		tokens: contextTokens,
		maxTokens: effectiveContextWindow,
		cachedTokens: response?.usage?.cachedTokens ?? null,
		promptTokens: response?.usage?.promptTokens ?? null,
		completionTokens: response?.usage?.completionTokens ?? null,
		prefixStable: ctx.turn.prefixStability?.stable,
		prefixDivergedAt: ctx.turn.prefixStability?.divergedAt,
		prefixRewritten: ctx.turn.prefixStability?.rewritten,
	});
	if (effectiveContextWindow) {
		const budgetResult = ctx.outputGuard?.processResponse(
			contextTokens,
			effectiveContextWindow,
		);
		// budget_exhausted is a harder threshold than proactive compaction's
		// (95% vs 80%) — if we're here, proactive compaction already failed
		// to keep up (e.g. cooldown window, or a single oversized turn).
		// Compact immediately rather than waiting for the next request to
		// fail with context_full.
		if (budgetResult?.action === "budget_exhausted") {
			const compacted = await compactLoopContext(
				ctx.config,
				ctx.messages as CompactableMessage[],
				{
					triggerTokens: 0,
					targetTokens: Math.floor(effectiveContextWindow * 0.75),
				},
			);
			const abort = await checkRunAbort(ctx);
			if (abort.kind !== "continue") return abort;
			if (compacted.changed) {
				ctx.messages = withSystemPrompt(
					ctx.context.systemPrompt,
					toMessages(compacted.messages),
				);
				ctx.contextWasCompacted = true;
				await ctx.config.onContextCompacted?.(ctx.messages);
				// Sync the append-only log with the compacted result.
				ctx.appendOnlyContext.resetSyncCursor();
				ctx.appendOnlyContext.syncMessages(
					compacted.messages as AgentMessage[],
				);
				await ctx.emit({
					type: "context_update",
					tokens: compacted.tokensAfter,
					maxTokens: effectiveContextWindow,
					compacted: true,
				});
				await intervene(ctx, {
					kind: "compaction",
					cause: "budget_exhausted",
					detector: "context_budget",
					message: `Context compacted from ${compacted.tokensBefore} to ${compacted.tokensAfter} tokens.`,
					iteration: ctx.iteration,
					counters: {
						tokensBefore: compacted.tokensBefore,
						tokensAfter: compacted.tokensAfter,
					},
				});
			}
		}
	}
	return CONTINUE;
}
