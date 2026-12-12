import { DIM_OFF, DIM_ON } from "../constants.ts";
import type { ArchiveLayout } from "../types.ts";

/** Frame geometry for the default bitmap shape. */
export const DEFAULT_COLS = 100;

export const DEFAULT_ROWS = 60;

/** Max frames to carry in every rebuilt request. */
export const MAX_FRAMES_DEFAULT = 60;

// ============================================================================
// Text-based Frame Layout (no Canvas dependency)
// ============================================================================

/** Paginate normalized text into pages that fit one frame's grid capacity. */
export function paginate(text: string, capacity: number): string[] {
	const chars = [...text];
	const pages: string[] = [];
	let start = 0;
	let cells = 0;
	let hasCell = false;

	for (let i = 0; i < chars.length; i++) {
		const ch = chars[i];
		if (!ch) continue;
		if (ch === DIM_ON || ch === DIM_OFF) continue;
		if (hasCell && cells + 1 > capacity) {
			pages.push(chars.slice(start, i).join(""));
			start = i;
			cells = 0;
		}
		cells += 1;
		hasCell = true;
	}

	if (hasCell) pages.push(chars.slice(start).join(""));
	return pages;
}

export function planArchive(
	archiveText: string,
	cols: number,
	rows: number,
	maxFrames: number,
): ArchiveLayout {
	const capacity = cols * rows;

	// Keep text at both edges (one page worth each).
	const edgeChars = capacity;
	const textHead = archiveText.slice(
		0,
		Math.min(edgeChars, archiveText.length),
	);
	const remaining = archiveText.slice(edgeChars);

	// Determine text tail.
	const tailLen = Math.min(edgeChars, remaining.length);
	const textTail = remaining.slice(-tailLen);
	const imagedMiddle = remaining.slice(0, remaining.length - tailLen);

	// Paginate the middle into frame pages.
	const framePages = paginate(imagedMiddle, capacity).slice(0, maxFrames);
	const keptText = textHead + framePages.join("") + textTail;
	const truncatedChars = archiveText.length - keptText.length;

	return {
		textHead,
		textTail,
		// The full kept source (head + imaged middle + tail): what the next
		// compaction folds forward and re-lays out.
		keptText,
		framePages,
		truncatedChars,
	};
}

/** Provider-specific optimal frame widths (chars per row). */
export const PROVIDER_COLS: Record<string, number> = {
	openai: DEFAULT_COLS,
	gpt4o: 120,
	"gpt4o-mini": 100,
	claude: 110,
	"claude-sonnet": 110,
	"claude-opus": 100,
	gemini: 120,
	"gemini-flash": 100,
	llama: 140,
	mistral: 130,
};

/** Resolve frame column count using provider hint. */
export function resolveCols(cols: number, provider?: string): number {
	if (!provider) return cols;
	const key = provider.toLowerCase();
	if (key in PROVIDER_COLS)
		return PROVIDER_COLS[key as keyof typeof PROVIDER_COLS] as number;
	return cols;
}
