import { clampLineToWidth, DIM, RESET } from "../../../terminal/primitives.ts";
import { wrapCodeLine } from "../code-layout.ts";
import { highlight, highlightAuto } from "../highlight.ts";
import { diffLineColor } from "../text-utils.ts";

/** Keep diff markers semantic while syntax and source spacing survive wrapping. */
export function renderCodeDiff(
	diff: string,
	width: number,
	language?: string,
): string[] {
	if (!diff.trim()) return [`${DIM}(no diff)${RESET}`];
	const rows: string[] = [];
	for (const raw of diff.split("\n")) {
		const color = diffLineColor(raw);
		const changed =
			(raw.startsWith("+") && !raw.startsWith("+++")) ||
			(raw.startsWith("-") && !raw.startsWith("---"));
		if (changed) {
			const code = raw.slice(1);
			const highlighted = language
				? highlight(code, language).value
				: highlightAuto(code).value;
			for (const segment of wrapCodeLine(highlighted, Math.max(1, width - 1)))
				rows.push(
					clampLineToWidth(
						`${color}${raw[0]}${RESET}${segment}${RESET}`,
						width,
					),
				);
		} else {
			for (const segment of wrapCodeLine(`${color}${raw}`, width))
				rows.push(segment);
		}
	}
	return rows;
}
