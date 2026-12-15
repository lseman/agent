import { Buffer } from "node:buffer";
import { isImageLine } from "./core-helpers.ts";
import { CURSOR_MARKER, clampLineToWidth, visibleWidth } from "./primitives.ts";
import { wrapTmuxPassthroughIfNeeded } from "./tmux.ts";

interface Point {
	column: number;
	row: number;
}
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
// Preserve styling, hyperlinks, and cursor markers while measuring printable cells.
const TOKENS =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: recognizes terminal ANSI sequences.
	/\x1b(?:\[[0-?]*[ -/]*[@-~]|[\]P_^][\s\S]*?(?:\x07|\x1b\\)|.)|[^\x1b]+/g;

/** Screen-local selection. A snapshot keeps streaming redraws from moving selected text. */
export class MouseSelection {
	private lines: readonly string[] = [];
	private snapshot: readonly string[] | null = null;
	private width = 0;
	private height = 0;
	private anchor: Point | null = null;
	private focus: Point | null = null;
	private dragging = false;
	private moved = false;

	get active(): boolean {
		return this.moved && this.snapshot !== null;
	}

	clear(): void {
		this.snapshot = null;
		this.anchor = null;
		this.focus = null;
		this.dragging = false;
		this.moved = false;
	}

	press(column: number, row: number): void {
		const displayed = this.snapshot ?? this.lines;
		this.clear();
		if (this.width < 1 || this.height < 1) return;
		this.snapshot = [...displayed];
		this.anchor = this.point(column, row);
		this.focus = this.anchor;
		this.dragging = true;
	}

	move(column: number, row: number): void {
		if (!this.dragging || !this.anchor) return;
		this.focus = this.point(column, row);
		this.moved ||=
			this.focus.column !== this.anchor.column ||
			this.focus.row !== this.anchor.row;
	}

	/** Null is an ordinary click; a string is a drag selection (possibly blank). */
	release(column: number, row: number): string | null {
		if (!this.dragging) return null;
		this.move(column, row);
		this.dragging = false;
		if (!this.active) {
			this.clear();
			return null;
		}
		return this.text();
	}

	text(): string {
		const range = this.range();
		if (!range || !this.snapshot) return "";
		const result: string[] = [];
		for (let row = range.start.row; row <= range.end.row; row++) {
			const line = this.snapshot[row] ?? "";
			const [start, end] = this.columns(row, range.start, range.end);
			if (isImageLine(line)) {
				result.push("");
				continue;
			}
			const plain = Bun.stripANSI(
				clampLineToWidth(line.replace(CURSOR_MARKER, ""), this.width),
			);
			let column = 0;
			let selected = "";
			for (const { segment } of segmenter.segment(plain)) {
				const width = visibleWidth(segment);
				if (column < end && column + width > start) selected += segment;
				column += width;
			}
			result.push(selected.trimEnd());
		}
		return result.join("\n");
	}

	/** Called only with the composed, unselected frame, before diffing. */
	render(lines: string[], width: number, height: number): string[] {
		if (width !== this.width || height !== this.height) this.clear();
		this.width = width;
		this.height = height;
		this.lines = lines;
		const range = this.range();
		if ((!this.active && !this.dragging) || !range || !this.snapshot)
			return lines;
		return Array.from({ length: height }, (_, row) => {
			const line = this.snapshot?.[row] ?? "";
			if (
				!this.active ||
				row < range.start.row ||
				row > range.end.row ||
				isImageLine(line)
			)
				return line;
			const [start, end] = this.columns(row, range.start, range.end);
			let column = 0;
			let output = "";
			for (const token of line.match(TOKENS) ?? []) {
				if (token.startsWith("\x1b")) {
					output += token;
					continue;
				}
				for (const { segment } of segmenter.segment(token)) {
					const width = visibleWidth(segment);
					output +=
						column < end && column + width > start
							? `\x1b[7m${segment}\x1b[27m`
							: segment;
					column += width;
				}
			}
			return output;
		});
	}

	private point(column: number, row: number): Point {
		return {
			column: Math.max(0, Math.min(this.width - 1, column)),
			row: Math.max(0, Math.min(this.height - 1, row)),
		};
	}

	private range(): { start: Point; end: Point } | null {
		if (!this.anchor || !this.focus) return null;
		const forward =
			this.anchor.row < this.focus.row ||
			(this.anchor.row === this.focus.row &&
				this.anchor.column <= this.focus.column);
		return forward
			? { start: this.anchor, end: this.focus }
			: { start: this.focus, end: this.anchor };
	}

	private columns(row: number, start: Point, end: Point): [number, number] {
		return [
			row === start.row ? start.column : 0,
			row === end.row ? end.column + 1 : this.width,
		];
	}
}

/** OSC 52 reaches the user's clipboard over SSH; tmux receives a passthrough envelope. */
export function selectionClipboardSequence(
	text: string,
	env: NodeJS.ProcessEnv = process.env,
): string {
	return wrapTmuxPassthroughIfNeeded(
		`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`,
		env,
	);
}
