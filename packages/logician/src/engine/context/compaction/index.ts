/**
 * Context compaction — token budget management, summarization, serialization.
 *
 * This package handles context compaction logic including token budget
 * tracking, summarization, and serialization of compacted content.
 */

export type { FrameConfig } from "./bitmap/index.ts";
export {
	compact as snapcompactCompact,
	computeFrameTokenOverhead,
} from "./bitmap/index.ts";
export type {
	CompactionMode,
	CompactionSettings,
	CompactionSummarizer,
	CompactToFitResult,
} from "./engine/index.ts";
export {
	compactToFit,
	microCompactCompactableMessages,
	pruneHistoricalToolOutputs,
	shakeCompaction,
} from "./engine/index.ts";
export {
	checkpointObjectiveFromMessages,
	resetToRunCheckpoint,
	retainCheckpointObjective,
} from "./history/checkpoint.ts";
export type { CompactionOutcome } from "./orchestration/session-compaction.ts";
export {
	runCompaction,
	shouldAutoCompact,
} from "./orchestration/session-compaction.ts";
