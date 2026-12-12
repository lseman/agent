import {
	clampLineToWidth,
	RESET,
	visibleWidth,
} from "../../../terminal/primitives.ts";
import { theme } from "../../../terminal/theme.ts";
import { wrapCodeLine } from "../code-layout.ts";
import { highlight, highlightAuto } from "../highlight.ts";

/** Shared code surface for assistant responses and expanded reasoning. */
export function renderCodeBlock(
	source: readonly string[],
	options: {
		width: number;
		language: string | null;
		closed: boolean;
		streaming: boolean;
	},
): string[] {
	const { width, language, closed, streaming } = options;
	const border = theme.fgRaw("mdCodeBlockBorder");
	const count = `${source.length} line${source.length === 1 ? "" : "s"}`;
	const state = closed ? "" : streaming ? " · streaming" : " · open fence";
	let title = `${language || "code"} · ${count}${state}`;
	if (!closed && visibleWidth(title) > width - 5)
		title = `${language || "code"}${state}`;
	const rows = [
		clampLineToWidth(
			`${border}  ┌─${RESET} ${theme.fg("mdCode", title)}`,
			width,
		),
	];
	const code = source.join("\n");
	const highlighted = language
		? highlight(code, language).value
		: highlightAuto(code).value;
	const lines = highlighted.split("\n");
	const available = Math.max(1, width - 4);
	for (let index = 0; index < source.length; index++) {
		for (const segment of wrapCodeLine(lines[index] ?? "", available)) {
			rows.push(
				clampLineToWidth(`${border}  │${RESET} ${segment}${RESET}`, width),
			);
		}
	}
	if (closed || !streaming)
		rows.push(clampLineToWidth(`${border}  └─${RESET}`, width));
	return rows;
}
