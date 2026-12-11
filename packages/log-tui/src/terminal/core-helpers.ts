// ── Terminal core helpers ────────────────────────────────────────────────────
// Small pure helpers extracted from core.ts: shared by the TUI class and the
// frame committer.

import type { OverlaySize } from "./overlay-types.ts";

export function isImageLine(line: string): boolean {
	return line.includes("\x1b_G") || line.includes("\x1b]1337;");
}

/** Parse a SizeValue into absolute value given a reference size */
export function parseSizeValue(
	value: OverlaySize | undefined,
	referenceSize: number,
): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "number") return value;
	const match = value.match(/^(\d+(?:\.\d+)?)%$/);
	if (match) {
		return Math.floor((referenceSize * parseFloat(match[1])) / 100);
	}
	return undefined;
}
