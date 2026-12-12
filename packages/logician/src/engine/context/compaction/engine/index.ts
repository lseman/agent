// Public interface; implementations are grouped by responsibility.

export {
	COMPACTION_TARGET_FRACTION,
	compactToFit,
	toMessages,
} from "./compact.ts";
export { shakeCompaction } from "./shake.ts";
export { estimateCompactionTokens } from "./tokens.ts";
export {
	microCompactCompactableMessages,
	pruneHistoricalToolOutputs,
} from "./trimming.ts";
export type {
	CompactionMode,
	CompactionSettings,
	CompactionSummarizer,
	CompactToFitResult,
	PrunedToolOutputsResult,
	PruneHistoricalToolOutputsOptions,
	RemoteCompactionResult,
	ShakeCompactionOptions,
} from "./types.ts";
