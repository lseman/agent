// Types
// ============================================================================

export type { CompactableMessage } from "../../../contracts/messages.ts";

/** One rendered snapcompact frame: a base64 PNG plus its geometry. */
export interface Frame {
	/** Base64-encoded PNG payload (empty when canvas unavailable). */
	data: string;
	/** Characters per row in the frame grid. */
	cols: number;
	/** Text rows in the frame grid. */
	rows: number;
	/** Characters actually printed onto this frame. */
	chars: number;
	/** Shape metadata (font name). */
	font?: string;
}

/** Provider-aware frame sizing configuration. */
export interface FrameConfig {
	/** Vision model provider for frame-size tuning ("gpt4o", "claude", "gemini", etc.). */
	provider?: string;
	/** Override columns; auto-resolved via PROVIDER_COLS when provider is set. */
	cols?: number;
	/** Override rows. */
	rows?: number;
	/** Force PNG rendering: true to enable, false to disable. */
	render?: boolean;
	/** Maximum frames to carry in rebuilt requests. */
	maxFrames?: number;
}

/** Archive of rendered frames persisted between compactions. */
export interface Archive {
	frames: Frame[];
	totalChars: number;
	truncatedChars: number;
	/** Full kept archive source (head + imaged middle + tail), folded forward
	 * by the next compaction. */
	text?: string;
	/** Oldest text region kept verbatim. */
	textHead?: string;
	/** Newest text region kept verbatim. */
	textTail?: string;
}

/** Compaction result carrying the summary + optional frame archive. */
export interface CompactResult {
	/** Human-readable summary shown in the compacted history. */
	summary: string;
	/** First entry ID that was kept (not compacted). */
	firstKeptEntryId?: string;
	/** Tokens in the payload before compaction. */
	tokensBefore: number;
	/** Frames carrying the archived history. */
	frames?: Frame[];
	/** Persisted archive data for the next compaction round. */
	preserveData?: Record<string, unknown>;
	/** Character count of what was archived. */
	archivedChars: number;
}

/** Frame layout from planArchive. */
export interface ArchiveLayout {
	textHead: string;
	textTail: string;
	keptText: string;
	framePages: string[];
	truncatedChars: number;
}

// ============================================================================
// Main Compact Function
// ============================================================================

export interface SerializeOptions {
	toolResultMaxChars?: number;
	truncateHeadRatio?: number;
	dimToolResults?: boolean;
	includeThinking?: boolean;
	/** Render frames as PNG images (default: auto-detect Bun availability). */
	render?: boolean;
	/** Vision model provider for frame-size tuning ("gpt4o", "claude", "gemini", etc.). */
	provider?: string;
}
