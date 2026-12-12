import { NEWLINE_GLYPH, SNAPCOMPACT_PRESERVE_KEY } from "../constants.ts";
import { FRAME_FONT, renderFramePng } from "../rendering/png.ts";
import { buildSummary, extractDigestLines } from "../text/digest.ts";
import {
	DIM_MARKERS,
	elideDataUrls,
	normalizeText,
} from "../text/normalization.ts";
import { serializeMessages, toBlockShape } from "../text/serialization.ts";
import type {
	Archive,
	CompactableMessage,
	CompactResult,
	Frame,
	SerializeOptions,
} from "../types.ts";
import {
	DEFAULT_COLS,
	DEFAULT_ROWS,
	MAX_FRAMES_DEFAULT,
	planArchive,
	resolveCols,
} from "./layout.ts";

/**
 * Compact messages into a structured archive using snapcompact.
 *
 * Strategy:
 *  1. Serialize the conversation into structured text.
 *  2. Normalize (Unicode folding, whitespace collapsing).
 *  3. Elide base64 data URLs (prevents corrupted images from poisoning requests).
 *  4. Plan foveated layout: text at both edges, framed middle.
 *  5. Produce a human-readable summary + frame archive for persistence.
 *
 * This implementation renders frames as PNG images for vision model consumption.
 * Falls back to text-only when rendering is disabled or fails.
 */
export async function compact(
	messages: CompactableMessage[],
	options?: {
		firstKeptEntryId?: string;
		previousArchive?: Archive;
		previousSummary?: string;
		maxFrames?: number;
		shape?: { cols?: number; rows?: number; lineRepeat?: number };
		serializeOptions?: SerializeOptions;
		/** Override frame rendering: true to force, false to disable. */
		render?: boolean;
	},
): Promise<CompactResult> {
	const maxFrames = options?.maxFrames ?? MAX_FRAMES_DEFAULT;

	// Provider-aware frame sizing.
	const cols = resolveCols(
		options?.shape?.cols ?? DEFAULT_COLS,
		options?.serializeOptions?.provider,
	);
	const rows = options?.shape?.rows ?? DEFAULT_ROWS;
	if (
		!Number.isSafeInteger(cols) ||
		cols <= 0 ||
		!Number.isSafeInteger(rows) ||
		rows <= 0 ||
		!Number.isSafeInteger(maxFrames) ||
		maxFrames < 0 ||
		!Number.isSafeInteger(cols * rows)
	) {
		throw new RangeError(
			"Snapcompact requires positive integer columns/rows and a nonnegative integer frame limit.",
		);
	}

	// The loop keeps OpenAI-shaped messages; the serializer and digest read
	// block-shaped ones.
	messages = messages.map(toBlockShape);

	// Serialize messages.
	const serialized = serializeMessages(messages, options?.serializeOptions);

	// Elide data URLs in the serialized output.
	const elided = elideDataUrls(serialized);

	// Fold in previous archive text if one exists.
	let archiveText = elided;
	if (options?.previousArchive) {
		// `text` is the full kept source; archives written before it was
		// carried in full fall back to their verbatim edges.
		const prev = options.previousArchive;
		const prevText =
			prev.text ??
			[prev.textHead, prev.textTail]
				.filter((part): part is string => Boolean(part))
				.join(NEWLINE_GLYPH);
		if (prevText) {
			archiveText = prevText + (archiveText ? NEWLINE_GLYPH + archiveText : "");
		}
	}

	// Fold in previous text summary if no archive exists.
	if (options?.previousSummary && !options?.previousArchive?.text) {
		archiveText =
			`[Summary of earlier history] ${options.previousSummary}` +
			(archiveText ? NEWLINE_GLYPH + archiveText : "");
	}

	// Normalize.
	const normalized = normalizeText(archiveText);

	// Plan foveated layout.
	const layout = planArchive(normalized, cols, rows, maxFrames);

	// Estimate character counts.
	const textChars = layout.textHead.length + layout.textTail.length;
	const frameChars = layout.framePages.reduce(
		(sum, page) => sum + page.replace(DIM_MARKERS, "").length,
		0,
	);
	const totalChars = frameChars + textChars;

	// Build frames from the planned pages.
	const renderPng = options?.render ?? true;
	const frames: Frame[] = await Promise.all(
		layout.framePages.map(async pageText => {
			const clean = pageText.replace(DIM_MARKERS, "");
			const rendered = Math.min(clean.length, cols * rows);
			let data = "";
			if (renderPng) {
				try {
					data = await renderFramePng(pageText, cols);
				} catch {
					// Fall back to text-only rendering.
				}
			}
			return {
				data,
				cols,
				rows,
				chars: rendered,
				font: FRAME_FONT,
			};
		}),
	);

	// Estimate tokens (rough: ~4 chars per token for English).
	const estimatedTokens = Math.ceil(totalChars / 4);
	const previousTotal = options?.previousArchive?.totalChars ?? 0;

	// Build human-readable summary.
	const summary = buildSummary(
		frames.length,
		totalChars,
		layout.truncatedChars,
		textChars,
		extractDigestLines(messages),
		options?.previousSummary,
	);

	const result: CompactResult = {
		summary,
		tokensBefore: estimatedTokens + previousTotal,
		archivedChars: totalChars,
	};
	if (frames.length > 0) result.frames = frames;
	const preserve =
		frames.length > 0 || layout.keptText.length > 0
			? {
					[SNAPCOMPACT_PRESERVE_KEY]: {
						frames,
						totalChars,
						truncatedChars:
							layout.truncatedChars +
							(options?.previousArchive?.truncatedChars ?? 0),
						text: layout.keptText,
						textHead: layout.textHead,
						textTail: layout.textTail,
					} as Archive,
				}
			: null;
	if (preserve) result.preserveData = preserve;
	return result;
}

/** Estimated token overhead per PNG frame sent to a vision model. */
export const PNG_FRAME_OVERHEAD_TOKENS = 200;

/** Compute token overhead for PNG frames. Accounts for base64 data + rendering cost. */
export function computeFrameTokenOverhead(frames: Frame[]): number {
	let total = 0;
	for (const frame of frames) {
		// PNG frames with data incur vision-model overhead; text-only frames do not.
		if (frame.data && frame.data.length > 0) {
			total += PNG_FRAME_OVERHEAD_TOKENS;
		}
	}
	return total;
}
