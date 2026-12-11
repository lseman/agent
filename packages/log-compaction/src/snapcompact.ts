// Re-export snapcompact functions/types from the canonical @logician/log-snapcompact package.
//
// Note: this package's own CompactableMessage (from ./types.ts) extends the one
// here with an extra snapcompact? field; callers in engine.ts use the local type.
// Consumers of this module get the same shapes.
export type {
	Archive,
	CompactableMessage,
	CompactResult,
	Frame,
	FrameConfig,
	SerializeOptions,
} from "@logician/log-snapcompact";
export {
	compact,
	computeFrameTokenOverhead,
	dimStopwords,
	elideDataUrls,
	NEWLINE_GLYPH,
	normalizeText,
	SNAPCOMPACT_PRESERVE_KEY,
	serializeMessages,
	stripDimMarkers,
	toBlockShape,
	truncateForSummary,
} from "@logician/log-snapcompact";
