import type {
	CompactableMessage,
	Message,
} from "../../../contracts/messages.ts";
import {
	type Archive,
	SNAPCOMPACT_PRESERVE_KEY,
	compact as snapcompact,
} from "../bitmap/index.ts";
import { findCutPoint } from "./cuts.ts";
import { generateInlineSummary } from "./summary.ts";
import { estimateContextTokens } from "./tokens.ts";
import { microCompactCompactableMessages } from "./trimming.ts";
import type {
	CompactionSettings,
	CompactionSummarizer,
	CompactToFitResult,
} from "./types.ts";

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
	enabled: true,
	mode: "snapcompact",
	reserveTokens: 16384,
	keepRecentTokens: 20000,
	contextWindow: 128000,
	protectedMessageCount: 3,
	force: false,
};

/** Payload fraction targeted after summarizing compaction. */
export const COMPACTION_TARGET_FRACTION = 0.65;

/** Convert compacted messages back to Message[]. Safe because compaction preserves structure. */
export function toMessages(msgs: CompactableMessage[]): Message[] {
	return msgs as Message[];
}

/**
 * Single entry point for all compaction: harness manual/auto compact, the
 * loop's context-full retry, and the builtin proactive hook all call this.
 *
 * Sequence:
 *  1. If already under `triggerTokens` and not `force`d, do nothing.
 *  2. Run the cheap micro pass (trim oversized bodies). If that brings the
 *     payload under `triggerTokens`, stop there.
 *  3. Otherwise run the full summarizing pass targeting `targetTokens`,
 *     using `summarize` when supplied (LLM-quality) or falling back to the
 *     local structured-text summary.
 */
export async function compactToFit(
	messages: CompactableMessage[],
	opts: {
		triggerTokens: number;
		/** Manual archives can preserve evidence even when replay costs more. */
		requireReduction?: boolean;
		targetTokens?: number | undefined;
		keepRecentMessages?: number | undefined;
		settings?: Partial<CompactionSettings> | undefined;
		summarize?: CompactionSummarizer | undefined;
		/** Remote (server-side) compaction summary function. */
		remoteSummarizer?: (messages: CompactableMessage[]) => Promise<string>;
	},
): Promise<CompactToFitResult> {
	const {
		triggerTokens,
		keepRecentMessages,
		settings,
		summarize,
		remoteSummarizer,
	} = opts;
	const force = triggerTokens <= 0;

	// Estimate current tokens
	const estimate = () => estimateContextTokens(messages).tokens;
	const tokensBefore = estimate();

	const effectiveSettings: CompactionSettings = {
		enabled: true,
		reserveTokens:
			settings?.reserveTokens ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens,
		keepRecentTokens:
			keepRecentMessages ?? DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
		contextWindow:
			settings?.contextWindow ?? DEFAULT_COMPACTION_SETTINGS.contextWindow,
		...settings,
	};

	if (!force && tokensBefore < triggerTokens) {
		return {
			messages,
			tokensBefore,
			tokensAfter: tokensBefore,
			changed: false,
		};
	}

	// Cheap pass: micro-compact (trim oversized bodies)
	const micro =
		effectiveSettings.mode === "snapcompact"
			? { messages, tokensBefore, tokensAfter: tokensBefore, changed: false }
			: microCompactCompactableMessages(messages);
	const microTokens = estimateContextTokens(micro.messages).tokens;
	if (!force && microTokens < triggerTokens) {
		return { ...micro, changed: micro.tokensAfter < micro.tokensBefore };
	}

	// Forced archive creation can be useful even without token savings.
	const requireReduction =
		opts.requireReduction ??
		(!force || effectiveSettings.mode !== "snapcompact");
	const fallback: CompactToFitResult =
		microTokens < tokensBefore
			? {
					messages: micro.messages,
					tokensBefore,
					tokensAfter: microTokens,
					changed: true,
				}
			: { messages, tokensBefore, tokensAfter: tokensBefore, changed: false };
	const select = (candidate: CompactToFitResult): CompactToFitResult => {
		if (requireReduction && candidate.tokensAfter >= fallback.tokensAfter)
			return fallback;
		return {
			...candidate,
			tokensBefore,
			changed: candidate.changed || fallback.changed,
		};
	};
	if (
		requireReduction &&
		opts.targetTokens !== undefined &&
		fallback.changed &&
		fallback.tokensAfter <= opts.targetTokens
	)
		return fallback;

	const first = await compactToFitFull(
		micro.messages,
		effectiveSettings,
		summarize,
		remoteSummarizer,
	);
	if (
		opts.targetTokens === undefined ||
		first.tokensAfter <= opts.targetTokens
	) {
		return select(first);
	}

	// Still over target — tighten the kept-recent-tokens budget and retry with
	// a smaller tail until the target is met or there's nothing left to cut.
	let best = first;
	for (const keepRecentTokens of [
		effectiveSettings.keepRecentTokens / 2,
		effectiveSettings.keepRecentTokens / 4,
		effectiveSettings.keepRecentTokens / 8,
		0,
	]) {
		const attempt = await compactToFitFull(
			micro.messages,
			{ ...effectiveSettings, keepRecentTokens },
			summarize,
			remoteSummarizer,
		);
		if (attempt.tokensAfter < best.tokensAfter) best = attempt;
		if (attempt.tokensAfter <= opts.targetTokens) return select(attempt);
	}
	return select(best);
}

export async function compactToFitFull(
	messages: CompactableMessage[],
	settings: CompactionSettings,
	summarize: CompactionSummarizer | undefined,
	remoteSummarizer:
		| ((messages: CompactableMessage[]) => Promise<string>)
		| undefined,
): Promise<CompactToFitResult> {
	// Find the cut point using turn-boundary-aware logic
	const cutPoint = findCutPoint(
		messages,
		0,
		messages.length,
		settings.keepRecentTokens,
	);

	if (
		cutPoint.firstKeptIndex >= messages.length ||
		cutPoint.firstKeptIndex <= 0
	) {
		return {
			messages,
			tokensBefore: estimateContextTokens(messages).tokens,
			tokensAfter: estimateContextTokens(messages).tokens,
			changed: false,
		};
	}

	const messagesToKeep = messages.slice(cutPoint.firstKeptIndex);
	const messagesToSummarize = messages.slice(0, cutPoint.firstKeptIndex);

	// Build compacted message list.
	let compacted: CompactableMessage[];
	let tokensAfter: number;
	if (settings.mode === "remote") {
		// Remote (server-side) compaction: delegate to provider's native endpoint.
		const summary = await remoteSummarizer?.(messagesToSummarize);
		const fallbackSummary =
			summary ?? generateInlineSummary(messagesToSummarize, settings);

		compacted = [
			{ role: "compactionSummary" as const, content: fallbackSummary },
			...messagesToKeep,
		];
		tokensAfter = estimateContextTokens(compacted).tokens;
	} else if (settings.mode === "snapcompact") {
		// Snapcompact: local, deterministic bitmap frame rendering with provider-aware sizing.
		const firstKeptId =
			messagesToSummarize[messagesToSummarize.length - 1]?.entryId;
		const frameConfig = settings.frameOptions;
		const compactOpts: {
			maxFrames?: number;
			firstKeptEntryId?: string;
			shape?: { cols?: number; rows?: number; lineRepeat?: number };
			serializeOptions?: {
				provider?: string;
				render?: boolean;
				toolResultMaxChars?: number;
			};
			render?: boolean;
			previousArchive?: Archive;
			previousSummary?: string;
		} = {
			maxFrames: frameConfig?.maxFrames ?? 40,
			serializeOptions: { toolResultMaxChars: Number.MAX_SAFE_INTEGER },
		};
		if (firstKeptId) compactOpts.firstKeptEntryId = firstKeptId;
		if (frameConfig) {
			if (frameConfig.cols || frameConfig.rows) {
				const shape: { cols?: number; rows?: number } = {};
				if (frameConfig.cols) shape.cols = frameConfig.cols;
				if (frameConfig.rows) shape.rows = frameConfig.rows;
				compactOpts.shape = shape;
			}
			if (frameConfig.render !== undefined)
				compactOpts.render = frameConfig.render;
			if (frameConfig.provider) {
				const opts: { provider?: string; render?: boolean } = {};
				if (frameConfig.provider) opts.provider = frameConfig.provider;
				if (frameConfig.render !== undefined) opts.render = frameConfig.render;
				compactOpts.serializeOptions = {
					...compactOpts.serializeOptions,
					...opts,
				};
			}
		}

		// Fold forward a prior compactionSummary about to be cut away, so its
		// archived text/frames aren't silently dropped — serializeMessages()
		// only understands user/assistant/toolResult roles and would otherwise
		// contribute nothing for it.
		const priorSummary = [...messagesToSummarize]
			.reverse()
			.find(m => m.role === "compactionSummary");
		if (priorSummary) {
			const priorArchive = (
				priorSummary.snapcompact as Record<string, unknown> | undefined
			)?.[SNAPCOMPACT_PRESERVE_KEY] as Archive | undefined;
			if (priorArchive) {
				compactOpts.previousArchive = priorArchive;
			} else if (
				typeof priorSummary.content === "string" &&
				priorSummary.content
			) {
				compactOpts.previousSummary = priorSummary.content;
			}
		}

		const result = await snapcompact(messagesToSummarize, compactOpts);

		compacted = [
			{
				role: "compactionSummary" as const,
				content: result.summary,
				timestamp: Date.now(),
				readFiles: [],
				modifiedFiles: [],
				snapcompact: result.preserveData,
			} as CompactableMessage,
			...messagesToKeep,
		];
		// The estimator includes archive text and frame overhead exactly once.
		tokensAfter = estimateContextTokens(compacted).tokens;
	} else {
		// Prefer the caller-supplied (typically LLM-based) summarizer; fall back
		// to the local structured-text summary when omitted or it fails.
		const summary =
			(await summarize?.(messagesToSummarize)) ??
			generateInlineSummary(messagesToSummarize, settings);

		compacted = [
			{ role: "compactionSummary" as const, content: summary },
			...messagesToKeep,
		];
		tokensAfter = estimateContextTokens(compacted).tokens;
	}

	return {
		messages: compacted,
		tokensBefore: estimateContextTokens(messages).tokens,
		tokensAfter,
		changed: true,
	};
}
