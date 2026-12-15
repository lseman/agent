import { resolveModelContextWindow } from "../../configuration/models.ts";
import { toMessages } from "../../context/compaction/engine/index.ts";
import type {
	AgentMessage,
	CompactableMessage,
	Message,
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
					ctx.registry.toToolDefinitions(ctx.turn.toolChoice),
					ctx.tokenEncoding,
				);
	const effectiveContextWindow = activeWindow(ctx);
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

	if (
		effectiveContextWindow &&
		ctx.outputGuard?.processResponse(contextTokens, effectiveContextWindow)
			.action === "budget_exhausted"
	)
		return compactTurnContext(ctx, "budget_exhausted", effectiveContextWindow);
	return CONTINUE;
}

function activeWindow({ config }: TurnContext) {
	return resolveModelContextWindow(
		config.models,
		config.model,
		config.contextWindowTokens,
	);
}

export async function installCompactedMessages(
	ctx: TurnContext,
	messages: Message[],
) {
	ctx.messages = withSystemPrompt(ctx.context.systemPrompt, messages);
	ctx.appendOnlyContext.resetSyncCursor();
	ctx.appendOnlyContext.syncMessages(ctx.messages as AgentMessage[]);
	await ctx.config.onContextCompacted?.(ctx.messages);
}

/** A provider overflow needs a smaller retry. Proactive compaction can be skipped. */
export async function compactTurnContext(
	ctx: TurnContext,
	cause: "context_full" | "budget_exhausted",
	window = activeWindow(ctx),
): Promise<PhaseOutcome> {
	const retry = cause === "context_full";
	const { changed, messages, tokensBefore, tokensAfter } =
		await compactLoopContext(ctx.config, ctx.messages as CompactableMessage[], {
			triggerTokens: 0,
			targetTokens: window ? Math.floor(window * 0.75) : undefined,
		});
	if (ctx.config.signal?.aborted) return checkRunAbort(ctx);
	if (!changed) {
		if (!retry) return CONTINUE;
		const summary =
			"Context compaction could not reduce the active transcript.";
		await ctx.emit({ type: "error", message: summary });
		return { kind: "finish", status: "failed", summary, source: "runtime" };
	}
	await installCompactedMessages(ctx, toMessages(messages));
	await ctx.emit({
		type: "context_update",
		tokens: tokensAfter,
		maxTokens: window,
		compacted: true,
	});
	await intervene(ctx, {
		kind: "compaction",
		cause,
		detector: retry ? "provider_retry" : "context_budget",
		message: `Context compacted from ${tokensBefore} to ${tokensAfter} tokens${retry ? " before retrying" : ""}.`,
		iteration: ctx.iteration,
		counters: { tokensBefore, tokensAfter },
	});
	return CONTINUE;
}
