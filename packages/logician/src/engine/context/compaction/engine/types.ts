import type { CompactableMessage } from "../../../contracts/messages.ts";
import type { FrameConfig } from "../bitmap/index.ts";

// ============================================================================
// Types
// ============================================================================
export interface RemoteCompactionOptions {
	/** Provider-specific compaction endpoint. When unset, uses the provider's native endpoint (e.g. /responses/compact for OpenAI). */
	endpoint?: string;
	/** Model to use for compaction. Falls back to the current model. */
	model?: string;
	/** Maximum tokens for the compaction response. */
	maxTokens?: number;
	/** Timeout in milliseconds for the remote compaction request. Defaults to 30 seconds. */
	timeoutMs?: number;
}

/** Result from a remote (server-side) compaction call. */
export interface RemoteCompactionResult {
	/** The compacted summary text returned by the provider. */
	summary: string;
	/** Optional preserve data returned by the provider (e.g. replacement history, compaction items). */
	preserveData?: Record<string, unknown>;
	/** Token usage reported by the provider, when available. */
	usage?:
		| {
				promptTokens?: number | undefined;
				completionTokens?: number | undefined;
				totalTokens?: number | undefined;
		  }
		| undefined;
}

/** Compaction thresholds and retention settings. */
export interface CompactionSettings {
	enabled: boolean;
	reserveTokens: number;
	keepRecentTokens: number;
	contextWindow?: number | undefined;
	/** Number of recent messages to always preserve (regardless of token budget). */
	protectedMessageCount?: number | undefined;
	/** Whether to force compaction regardless of current token usage. */
	force?: boolean | undefined;
	/** Compaction strategy: "auto" (micro + LLM or inline summary), "snapcompact" (local bitmap frames), "remote" (provider-native server compaction), or "shake" (drop recoverable content). */
	mode?: "auto" | "llm" | "snapcompact" | "remote" | "shake";
	/** Provider-aware frame sizing for snapcompact PNG rendering. */
	frameOptions?: FrameConfig;
	/** Remote (server-side) compaction configuration. */
	remoteCompaction?: RemoteCompactionOptions;
}

/** Estimated context-token usage for a message list. */
export interface ContextUsageEstimate {
	tokens: number;
	usageTokens: number;
	trailingTokens: number;
	lastUsageIndex: number | null;
}

/** Cut point result for compaction. */
export interface CutPointResult {
	firstKeptIndex: number;
	/** UUID of the first kept entry (set when messages carry entryId). */
	firstKeptEntryId?: string | undefined;
	turnStartIndex: number; // -1 if cut is clean (at user message)
	isSplitTurn: boolean;
	/** Index of the first protected message (system prompt boundary). */
	protectedStartIndex: number;
	/** Index of the last protected message (recent messages boundary). */
	protectedEndIndex: number;
}

// ============================================================================
// compactToFit — bridges Message[] format to the new compaction system
// ============================================================================

/** Result of compactToFit, compatible with messages.ts CompactionResult. */
export interface CompactToFitResult {
	messages: CompactableMessage[];
	tokensBefore: number;
	tokensAfter: number;
	changed: boolean;
}

/** Produces the replacement summary text for the older (compacted-away) block. */
export type CompactionSummarizer = (
	messages: CompactableMessage[],
) => Promise<string | null>;

export interface PruneHistoricalToolOutputsOptions {
	/** Number of recent turns (user-assistant cycles) to keep untouched. Default: 2. */
	keepRecentTurns?: number | undefined;
	/** Maximum character length before a historical tool output is trimmed. Default: 600. */
	maxHistoricalChars?: number | undefined;
	/** Number of head lines to keep when trimming. Default: 5. */
	headLines?: number | undefined;
	/** Number of tail lines to keep when trimming. Default: 5. */
	tailLines?: number | undefined;
}

export interface PrunedToolOutputsResult {
	messages: CompactableMessage[];
	prunedCount: number;
	charactersSaved: number;
	tokensSaved: number;
	changed: boolean;
}

// ============================================================================
// Shake compaction — drop recoverable heavy content without LLM
// ============================================================================

export interface ShakeCompactionOptions {
	/** Number of recent turns to keep fully intact. Default: 2. */
	keepRecentTurns?: number | undefined;
	/** Max chars for a historical tool result before dropping it entirely. Default: 2000. */
	historicalToolResultThreshold?: number | undefined;
	/** Max chars for a historical assistant message content. Default: 500. */
	historicalAssistantThreshold?: number | undefined;
	/** Max chars for a historical user message content. Default: 500. */
	historicalUserThreshold?: number | undefined;
}

/** Compaction mode: shake, auto, or llm. */
export type CompactionMode = "shake" | "auto" | "llm" | "snapcompact";
