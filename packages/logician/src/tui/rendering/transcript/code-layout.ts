import { RESET, visibleWidth } from "../../terminal/primitives.ts";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const ESC = "\u001b";
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI SGR and printable source runs.
const CODE_PARTS = /\x1b\[[\d;]*m|[^\x00-\x08\x0a-\x1f\x7f]+/g;

function rememberStyle(sequence: string, styles: Map<number, string>): void {
	const values = sequence
		.slice(2, -1)
		.split(";")
		.map(value => Number(value || 0));
	for (let index = 0; index < values.length; index++) {
		const value = values[index];
		if (value === 0) {
			styles.clear();
			continue;
		}
		if (value === 38 || value === 48) {
			const count = values[index + 1] === 2 ? 5 : 3;
			styles.set(
				value,
				`${ESC}[${values.slice(index, index + count).join(";")}m`,
			);
			index += count - 1;
		} else if (value === 39 || value === 49) styles.delete(value - 1);
		else if (value === 22) {
			styles.delete(1);
			styles.delete(2);
		} else if (value === 23 || value === 24 || value === 27 || value === 29)
			styles.delete(value - 20);
		else if (
			value === 1 ||
			value === 2 ||
			value === 3 ||
			value === 4 ||
			value === 7 ||
			value === 9
		)
			styles.set(value, `${ESC}[${value}m`);
	}
}

/** Hard-wrap code without trimming whitespace, splitting graphemes, or losing SGR colors. */
export function wrapCodeLine(
	input: string,
	width: number,
	tabSize = 4,
): string[] {
	const limit = Math.max(1, Math.floor(width));
	const rows: string[] = [];
	const styles = new Map<number, string>();
	let row = "";
	let columns = 0;
	let sourceColumn = 0;
	const append = (character: string) => {
		const size = visibleWidth(character);
		if (columns > 0 && columns + size > limit) {
			rows.push(row + RESET);
			row = [...styles.values()].join("");
			columns = 0;
		}
		row += size > limit ? "�" : character;
		columns += size > limit ? 1 : size;
		sourceColumn += size;
	};
	// Only SGR sequences are part of highlighted code. Other control bytes are
	// omitted so file/model content cannot inject terminal commands into a block.
	for (const match of input.matchAll(CODE_PARTS)) {
		const part = match[0];
		if (part.startsWith(ESC)) {
			row += part;
			rememberStyle(part, styles);
			continue;
		}
		// ASCII source avoids grapheme segmentation in the common case.
		const units = /^[\x20-\x7e\t]*$/.test(part)
			? part
			: Array.from(segmenter.segment(part), value => value.segment);
		for (const unit of units) {
			if (unit === "\t") {
				const spaces = tabSize - (sourceColumn % tabSize);
				for (let index = 0; index < spaces; index++) append(" ");
			} else append(unit);
		}
	}
	rows.push(row + RESET);
	return rows;
}
