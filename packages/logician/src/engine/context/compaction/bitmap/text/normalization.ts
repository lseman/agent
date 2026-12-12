// Text.

import { DIM_OFF, DIM_ON, NEWLINE_GLYPH } from "../constants.ts";
import { snapcompactSupportedChars } from "../native.ts";
import { FRAME_FONT } from "../rendering/png.ts";

/** Stopwords that readers can reconstruct from context. */
export const STOPWORDS = new Set(
	(
		"the a an and or of to in on at as is are was were be been by for with that " +
		"this it its from had has have not but he she his her they their them which " +
		"also who whom when where while will would could should there then than into " +
		"over under about after before between during each such these those some most " +
		"more other only so"
	).split(" "),
);

// ============================================================================
// Text Normalization
// ============================================================================

/** Unicode code-point folds for characters the bitmap fonts cannot render. */
export const CHAR_FOLD: Record<string, string> = {
	"\u2018": "'",
	"\u2019": "'",
	"\u201a": "'",
	"\u201b": "'",
	"\u201c": '"',
	"\u201d": '"',
	"\u201e": '"',
	"\u2032": "'",
	"\u2033": '"',
	"\u2010": "-",
	"\u2011": "-",
	"\u2012": "-",
	"\u2013": "-",
	"\u2014": "-",
	"\u2015": "-",
	"\u2212": "-",
	"\u2026": "...",
	"\u22ef": "...",
	"\u2022": "*",
	"\u2023": "*",
	"\u2219": "*",
	"\u25cf": "*",
	"\u25a0": "*",
	"\u25aa": "*",
	"\u2190": "<-",
	"\u2191": "^",
	"\u2192": "->",
	"\u2193": "v",
	"\u2194": "<->",
	"\u21d0": "<=",
	"\u21d2": "=>",
	"\u21d4": "<=>",
	"\u2713": "v",
	"\u2714": "v",
	"\u2717": "x",
	"\u2718": "x",
	"\u2044": "/",
	"\u2024": ".",
	"\u2025": "..",
	"\u00ab": '"',
	"\u00bb": '"',
};

/** Emoji → text labels for tool output. */
export const EMOJI_FOLD: Record<string, string> = {
	"✅": "[OK]",
	"☑": "[OK]",
	"✔": "[OK]",
	"❌": "[FAIL]",
	"❎": "[FAIL]",
	"✖": "[FAIL]",
	"⚠": "[WARN]",
	"🚨": "[ALERT]",
	ℹ: "[INFO]",
	"🐛": "[BUG]",
	"💥": "[CRASH]",
	"🔥": "[HOT]",
	"🔒": "[LOCK]",
	"🔓": "[UNLOCK]",
	"📁": "[DIR]",
	"📂": "[DIR]",
	"📄": "[FILE]",
	"📝": "[NOTE]",
	"🧪": "[TEST]",
	"⏳": "[WAIT]",
	"⌛": "[WAIT]",
	"🚀": "[RUN]",
};

export const EMOJI_PICTOGRAPH = /\p{Extended_Pictographic}/u;

export const DIM_MARKERS = /[\u000e\u000f]/g;

export const COLLAPSIBLE = /[\s\p{Cf}]+/gu;

export const LINE_BREAK = /[\n\r\u2028\u2029]/;

export const EDGE_RUNS = /^[ \u2588]+|[ \u2588]+$/g;

export const UNRENDERABLE = /[\p{Cc}\p{Mn}\p{Me}\p{Cs}]/u;

export const COMBINING_MARKS = /\p{M}+/gu;

/** Strip zero-width dim markers from text. */
export function stripDimMarkers(text: string): string {
	return text.replace(DIM_MARKERS, "");
}

/**
 * Characters `FRAME_FONT` can actually render, queried once from the native
 * rasterizer's real glyph table (lazy — no native call until text needs
 * normalizing). Probes Latin-1 Supplement + Latin Extended-A/B + IPA
 * Extensions, which covers accented Latin scripts; anything outside that
 * range still falls through to the NFKD/emoji/box-drawing folds below.
 */
let fontRenderableChars: ReadonlySet<string> | undefined;

export function isRenderableByFrameFont(ch: string): boolean {
	if (!fontRenderableChars) {
		let candidates = "";
		for (let cp = 0x20; cp <= 0x2ee; cp++) {
			if (cp === 0x7f) continue;
			candidates += String.fromCodePoint(cp);
		}
		fontRenderableChars = new Set(
			snapcompactSupportedChars(FRAME_FONT, candidates),
		);
	}
	return fontRenderableChars.has(ch);
}

/** Normalize text for bitmap rendering: fold Unicode, collapse whitespace,
 *  replace newlines with block glyphs, drop unrenderable characters. */
export function normalizeText(text: string): string {
	const stripped = text.includes("\u001b") ? Bun.stripANSI(text) : text;
	const collapsed = stripped
		.replace(COLLAPSIBLE, run =>
			LINE_BREAK.test(run) ? NEWLINE_GLYPH : /[^\p{Cf}]/u.test(run) ? " " : "",
		)
		.replace(EDGE_RUNS, "");

	const chars = [...collapsed];
	const out: string[] = [];

	for (const ch of chars) {
		const cp = ch.codePointAt(0);
		if (cp === undefined) continue;

		const folded = CHAR_FOLD[ch];
		if (folded !== undefined) {
			out.push(folded);
			continue;
		}

		// Ask the native font's real glyph table (Latin-1/Extended-A/B/IPA)
		// instead of assuming ASCII-only, so accented Latin text like é/ñ/ü
		// prints intact instead of NFKD-decomposing.
		if (cp >= 0x20 && cp < 0x7f) {
			out.push(ch);
			continue;
		}
		if (isRenderableByFrameFont(ch)) {
			out.push(ch);
			continue;
		}

		if (ch === DIM_ON || ch === DIM_OFF || ch === NEWLINE_GLYPH) {
			out.push(ch);
			continue;
		}

		const emoji = EMOJI_FOLD[ch];
		if (emoji !== undefined) {
			out.push(emoji);
			continue;
		}
		if (EMOJI_PICTOGRAPH.test(ch)) continue;

		if (cp >= 0x2500 && cp <= 0x25ff) {
			out.push(
				cp === 0x2502 || cp === 0x2503
					? "|"
					: cp === 0x2500 || cp === 0x2501
						? "-"
						: "+",
			);
			continue;
		}

		const decomposed = ch.normalize("NFKD").replace(COMBINING_MARKS, "");
		if (decomposed.length === 1) {
			const folded = CHAR_FOLD[ch];
			if (folded !== undefined) out.push(folded);
			else {
				const code = decomposed.codePointAt(0);
				if (code !== undefined && code >= 0x20 && code < 0x7f)
					out.push(decomposed);
				else if (UNRENDERABLE.test(ch)) continue;
				else out.push("?");
			}
		} else if (decomposed.length > 1) {
			const first = decomposed.charAt(0);
			const firstCp = first.codePointAt(0);
			if (firstCp !== undefined && firstCp >= 0x20 && firstCp < 0x7f)
				out.push(first);
			else out.push(CHAR_FOLD[ch] ?? "?");
		} else {
			out.push(CHAR_FOLD[ch] ?? "?");
		}
	}

	return out.join("").replace(/ +/g, " ").replace(EDGE_RUNS, "");
}

// ============================================================================
// Stopword dimming
// ============================================================================

export const ALPHA_RUN = /[a-zA-Z\u00c0-\u00d6\u00d8-\u00ff]+/g;

export const DIM_MARKER_SPLIT = /([\u000e\u000f])/;

/** Wrap stopwords in DIM_ON/DIM_OFF so they print in dim ink. */
export function dimStopwords(text: string): string {
	const parts = text.split(DIM_MARKER_SPLIT);
	let dim = false;
	let out = "";

	for (const part of parts) {
		if (part === DIM_ON) {
			dim = true;
			out += part;
		} else if (part === DIM_OFF) {
			dim = false;
			out += part;
		} else if (dim) {
			out += part;
		} else {
			out += part.replace(ALPHA_RUN, word =>
				STOPWORDS.has(word.toLowerCase()) ? DIM_ON + word + DIM_OFF : word,
			);
		}
	}

	return out;
}

// ============================================================================
// Data URL elision
// ============================================================================

export const DATA_URL_RE =
	/data:([A-Za-z][\w.+-]*\/[\w.+-]+(?:;[\w!#$%&'*+.^|~-]+=[\w!#$%&'*+.^|~-]+)*);base64,([A-Za-z0-9+/=]{40,})/gi;

export function elideDataUrls(text: string): string {
	if (!/;base64,/i.test(text)) return text;
	return text.replace(
		DATA_URL_RE,
		(_match, mime) => `[data URL omitted: ${mime}]`,
	);
}
