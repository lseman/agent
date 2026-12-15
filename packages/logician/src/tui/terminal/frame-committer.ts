// ── Frame committer ──────────────────────────────────────────────────────────
// The diff tail of the render pipeline: takes a fully composed frame (lines
// after overlay composition) and writes only what changed against the last
// committed frame. It owns every piece of cross-frame render state — the
// previous-lines buffer, the hardware-cursor position/visibility cache, and
// per-frame metrics — so TUI's render methods stay thin orchestration and the
// diff logic is testable without a terminal: inject a write function and
// assert the emitted escape sequences.

import { Buffer } from "node:buffer";
import { appendFileSync } from "node:fs";
import process from "node:process";
import { isImageLine } from "./core-helpers.ts";
import { MouseSelection } from "./mouse-selection.ts";
import { CURSOR_MARKER, clampLineToWidth, visibleWidth } from "./primitives.ts";

export interface RendererMetrics {
	bytesWritten: number;
	diffTimeMs: number;
	frameTimeMs: number;
	layoutTimeMs: number;
	writeTimeMs: number;
}

export const EMPTY_RENDERER_METRICS: RendererMetrics = {
	bytesWritten: 0,
	diffTimeMs: 0,
	frameTimeMs: 0,
	layoutTimeMs: 0,
	writeTimeMs: 0,
};

// ── Render debug logging ─────────────────────────────────────────────────────
// Opt-in, off by default: LOGICIAN_TUI_DEBUG_RENDER=1 appends one JSON line per
// frame to the given path (or ./logician-tui-render.log). Writing to a file
// rather than stdout/stderr keeps it out of the alt-screen buffer being
// measured. This is the only consumer of RendererMetrics today — without it
// the per-frame timing/dirty-row data the renderer computes had nowhere to
// go, so profiling real sessions meant adding ad-hoc console.error calls.
const RENDER_DEBUG_ENABLED = process.env.LOGICIAN_TUI_DEBUG_RENDER === "1";
const RENDER_DEBUG_PATH =
	process.env.LOGICIAN_TUI_DEBUG_RENDER_PATH || "logician-tui-render.log";

function logRenderMetrics(metrics: RendererMetrics): void {
	try {
		appendFileSync(
			RENDER_DEBUG_PATH,
			`${JSON.stringify({ t: Date.now(), ...metrics })}\n`,
		);
	} catch {
		// Debug logging is best-effort; never let it break rendering.
	}
}

export class FrameCommitter {
	readonly selection = new MouseSelection();
	private previousLines: string[] = [];
	private previousCursorRow = -1;
	private previousCursorCol = -1;
	private previousCursorVisible: boolean | null = null;
	private lastMetrics: RendererMetrics = EMPTY_RENDERER_METRICS;

	constructor(
		private readonly write: (data: string) => void,
		private readonly getShowHardwareCursor: () => boolean,
	) {}

	/** Drop the cross-frame cache so the next commit() repaints everything. */
	reset(): void {
		this.previousLines = [];
		this.previousCursorRow = -1;
		this.previousCursorCol = -1;
		this.previousCursorVisible = null;
	}

	/** Force a hardware-cursor visibility update on the next frame — used
	 * when streaming state flips which cursor should be visible. */
	forceCursorRefresh(): void {
		this.previousCursorVisible = null;
	}

	get lastRenderMetrics(): RendererMetrics {
		return { ...this.lastMetrics };
	}

	/**
	 * Diff `finalLines` against the last committed frame, write only the
	 * changed cells, park the hardware cursor at CURSOR_MARKER (or
	 * `fallbackCursorRow` if no component emitted one), and record render
	 * metrics. Shared tail for both the legacy fixed-region layout and the
	 * constrained layout engine — everything upstream of this differs only in
	 * how `finalLines` and `fallbackCursorRow` were produced.
	 */
	commit(
		finalLines: string[],
		termWidth: number,
		termHeight: number,
		frameStartedAt: number,
		fallbackCursorRow: number,
	): void {
		finalLines = this.selection.render(
			finalLines,
			Math.max(1, termWidth - 1),
			termHeight,
		);
		const layoutFinishedAt = performance.now();
		// Owned by TUI; read through the injected getter at commit time.
		const showHardwareCursor = this.getShowHardwareCursor();

		// Leave the physical last column unused: writing it can put terminals into
		// pending-autowrap state and shift the next update down a row.
		const renderWidth = Math.max(1, termWidth - 1);
		let changes = "";

		// The InputBar marks the edit position with CURSOR_MARKER. Find it so we
		// can park the hardware cursor exactly there, and strip it from output.
		let markerRow = -1;
		let markerCol = 0;

		for (let row = 0; row < termHeight; row++) {
			const prevLine = this.previousLines[row];
			const newLine =
				row < finalLines.length ? finalLines[row] : " ".repeat(termWidth);
			const hasMarker = newLine.includes(CURSOR_MARKER);

			// Extract cursor marker position before stripping. Done for every
			// row, even ones whose text didn't change, since the marker can
			// land on such a row while other rows moved.
			if (hasMarker) {
				const markerIdx = newLine.indexOf(CURSOR_MARKER);
				markerRow = row;
				markerCol = visibleWidth(newLine.slice(0, markerIdx));
			}

			// Most rows are untouched most frames (static scrollback, blank
			// padding, unrelated status regions). Skip the marker-strip
			// allocation and cell parse entirely when the raw row is identical
			// to last frame — a row carrying the marker but unchanged text
			// still stripped to the same string both times, so re-diffing it
			// would be a no-op anyway.
			if (prevLine === newLine) continue;

			// Strip CURSOR_MARKER for cell parsing
			const cleanNew = newLine.replace(CURSOR_MARKER, "");
			const cleanPrev = prevLine?.replace(CURSOR_MARKER, "") ?? "";

			// Image protocols are commands rather than printable cells. Repaint
			// those rows atomically instead of trying to split their payload.
			if (isImageLine(cleanNew) || isImageLine(cleanPrev)) {
				if (cleanNew !== cleanPrev) {
					changes += `\x1b[${row + 1};1H\x1b[0m\x1b[2K`;
					changes += isImageLine(cleanNew)
						? cleanNew
						: clampLineToWidth(cleanNew, renderWidth);
				}
				continue;
			}

			// Reachable when the raw lines differed only in marker position —
			// stripping the marker made both sides equal, so there's nothing
			// left to diff.
			if (cleanPrev === cleanNew) continue;

			// Rewrite the changed row atomically. No cell-level diff needed:
			// \x1b[2K clears the line, the content replaces it, and the
			// hyperlink is restored. This matches pi's approach.
			const closeHyperlink = "\x1b]8;;\x1b\\";
			const clipped = clampLineToWidth(cleanNew, renderWidth);
			changes += `\x1b[${row + 1};1H${closeHyperlink}\x1b[0m\x1b[2K${clipped}${closeHyperlink}`;
		}

		this.previousLines = finalLines;
		const cursorRow = markerRow >= 0 ? markerRow + 1 : fallbackCursorRow;
		const cursorCol = markerRow >= 0 ? Math.min(termWidth, markerCol + 1) : 1;
		const cursorMoved =
			changes.length > 0 ||
			cursorRow !== this.previousCursorRow ||
			cursorCol !== this.previousCursorCol;
		const cursorUpdate = cursorMoved ? `\x1b[${cursorRow};${cursorCol}H` : "";
		const visibilityChanged = showHardwareCursor !== this.previousCursorVisible;
		const visibilityUpdate = visibilityChanged
			? showHardwareCursor
				? "\x1b[?25h"
				: "\x1b[?25l"
			: "";
		const diffFinishedAt = performance.now();
		const writeStartedAt = performance.now();
		let bytesWritten = 0;
		if (changes) {
			// Cursor restoration is part of the synchronized frame, so the user
			// never observes it parked on the last streamed cell.
			const buffer =
				`\x1b[?2026h${changes}${cursorUpdate}${visibilityUpdate}` +
				"\x1b[?2026l";
			this.write(buffer);
			bytesWritten = Buffer.byteLength(buffer);
		} else {
			const terminalStateUpdate = cursorUpdate + visibilityUpdate;
			if (terminalStateUpdate) {
				this.write(terminalStateUpdate);
				bytesWritten = Buffer.byteLength(terminalStateUpdate);
			}
		}
		if (cursorMoved) {
			this.previousCursorRow = cursorRow;
			this.previousCursorCol = cursorCol;
		}
		if (visibilityChanged) {
			this.previousCursorVisible = showHardwareCursor;
		}
		const frameFinishedAt = performance.now();
		this.lastMetrics = {
			bytesWritten,
			diffTimeMs: diffFinishedAt - layoutFinishedAt,
			frameTimeMs: frameFinishedAt - frameStartedAt,
			layoutTimeMs: layoutFinishedAt - frameStartedAt,
			writeTimeMs: frameFinishedAt - writeStartedAt,
		};
		if (RENDER_DEBUG_ENABLED) logRenderMetrics(this.lastMetrics);
	}
}
