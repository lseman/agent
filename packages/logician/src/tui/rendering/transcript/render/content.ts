// ── Transcript generic content/text rendering ───────────────────────────────
// Line-numbered file previews, syntax-highlighted content,
// and the shared truncation helpers used throughout the transcript renderers.

import { clampLineToWidth, DIM, RESET } from "../../../terminal/core.ts";
import { theme } from "../../../terminal/theme.ts";
import { wrapCodeLine } from "../code-layout.ts";
import { highlight } from "../highlight.ts";

/** File previews preserve exact source whitespace and syntax through soft wrapping. */
export function renderFileContent(
	text: string,
	width: number,
	totalLines: number,
	language: string | undefined,
	expanded: boolean,
): string[] {
	const source = text.split("\n");
	const count =
		expanded || totalLines <= 8 ? source.length : Math.min(8, source.length);
	const digits = String(Math.max(totalLines, source.length)).length;
	const available = Math.max(1, width - digits - 3);
	const visible =
		count < source.length ? source.slice(0, count).join("\n") : text;
	const highlighted = language ? highlight(visible, language).value : visible;
	const colored = highlighted.split("\n");
	const rows: string[] = [];
	for (let index = 0; index < count; index++) {
		const spans = wrapCodeLine(
			colored[index] ?? source[index] ?? "",
			available,
		);
		for (let segment = 0; segment < spans.length; segment++) {
			const label =
				segment === 0
					? String(index + 1).padStart(digits, " ")
					: " ".repeat(digits);
			rows.push(
				clampLineToWidth(
					`${theme.fgRaw("dim")}${label} │ ${RESET}${theme.fgRaw("assistantText")}${spans[segment]}`,
					width,
				),
			);
		}
	}
	return rows;
}

export function truncateText(text: string, maxMessageLength: number): string {
	if (text.length <= maxMessageLength) return text;
	return withTruncationMarker(text.slice(0, maxMessageLength));
}

/** Appends the shared "content cut off" marker used by every truncation path. */
export function withTruncationMarker(text: string): string {
	return `${text}\n\n${DIM}[truncated]${RESET}`;
}
