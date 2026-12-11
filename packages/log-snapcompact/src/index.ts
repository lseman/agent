// Public interface; implementations are grouped by responsibility.

export { compact, computeFrameTokenOverhead } from "./archive/compact.ts";
export { NEWLINE_GLYPH, SNAPCOMPACT_PRESERVE_KEY } from "./constants.ts";
export {
	dimStopwords,
	elideDataUrls,
	normalizeText,
	stripDimMarkers,
} from "./text/normalization.ts";
export {
	serializeMessages,
	toBlockShape,
	truncateForSummary,
} from "./text/serialization.ts";
export type {
	Archive,
	CompactableMessage,
	CompactResult,
	Frame,
	FrameConfig,
	SerializeOptions,
} from "./types.ts";
