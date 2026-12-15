// ── Minimal TUI core ──────────────────────────────────────────────────────────
// Differential rendering engine — minimal, no external deps

export { normalizeKeyboardInput } from "./input/protocol.ts";
export type { OverlayHandle, OverlayOptions } from "./overlay-types.ts";
// Component/Container/CURSOR_MARKER/ANSI string utilities live in
// primitives.ts, which the layout engine (rendering/layout.ts and its
// dependents) also imports. core.ts must not import the layout engine at
// module scope: primitives.ts <- layout.ts <- core.ts would otherwise close
// a cycle back through this file, and since stack.ts/scroll-view.ts extend
// Container at module-evaluation time, Node's ESM loader hits Container
// still in its temporal dead zone and crashes. The three layout-engine
// functions core.ts needs are only ever called inside method bodies, so a
// one-way, deferred-in-effect dependency (this file importing rendering/,
// never the reverse) is safe.
export {
	BOLD,
	type Component,
	Container,
	CURSOR_MARKER,
	clampLineToWidth,
	DIM,
	type Focusable,
	RESET,
	type Scrollable,
	visibleWidth,
} from "./primitives.ts";

import { Buffer } from "node:buffer";
import {
	getComponentBoxAt,
	getScrollViewsAt,
	type LayoutFrame,
	type LayoutRect,
	renderLayoutFrame,
} from "../rendering/layout.ts";
import { FrameCommitter, type RendererMetrics } from "./frame-committer.ts";
import {
	logInputTrace,
	normalizeKeyboardInput,
	parseSgrMouseInput,
	splitNavigationBatch,
	TerminalInputBuffer,
} from "./input/protocol.ts";
import { selectionClipboardSequence } from "./mouse-selection.ts";
import { OverlayManager } from "./overlay-manager.ts";
import type {
	OverlayAnchor,
	OverlayHandle,
	OverlayOptions,
} from "./overlay-types.ts";
import {
	type Component,
	Container,
	clampLineToWidth,
	compositeTuiLine,
	type Focusable,
	isFocusable,
	type Scrollable,
	visibleWidth,
} from "./primitives.ts";

export type { RendererMetrics } from "./frame-committer.ts";

// ── Terminal input ───────────────────────────────────────────────────────────
// Keyboard comes from process.stdin in raw mode (pi-style). The bridge child's
// events arrive on its own stdout pipe, so stdin is free for the keyboard.
import process from "node:process";
import { parseSizeValue } from "./core-helpers.ts";
import { theme } from "./theme.ts";

// ── TUI — Differential rendering ────────────────────────────────────────────

interface MouseClickContext {
	frame: LayoutFrame | null;
	rects: Array<{ rect: LayoutRect; onClick: () => void }>;
}

export class TUI extends Container {
	private renderRequested = false;
	private renderImmediateRequested = false;
	private renderTimer: ReturnType<typeof setTimeout> | null = null;
	private lastRenderFinishedAt = 0;
	// Constant 60fps frame pacing (16ms interval). Pi's alt-screen renderer
	// uses the same constant interval — during streaming the per-frame work
	// is dominated by unchanged rows that the row-level diff skips, so there
	// is no benefit to throttling. Keeping 60fps avoids the perceptible
	// choppiness that 30fps streaming introduced.
	private started = false;
	private stopped = false;
	private focusedComponent: Component | null = null;
	private readonly overlays = new OverlayManager({
		getFocus: () => this.focusedComponent,
		setFocus: component => this.setFocus(component),
		requestRender: () => this.requestRender(),
	});
	private inputListeners: Set<
		(data: string) => { consume?: boolean; data?: string } | undefined
	> = new Set();
	private stdinHandler: ((data: string | Buffer) => void) | null = null;
	private stdinBuffer: TerminalInputBuffer | null = null;
	private resizeHandler: (() => void) | null = null;
	private wasRaw = false;
	private _scrollOffsetInternal: number = 0;
	private _viewportHeight: number = 0;
	// Cross-frame render state (previous-lines buffer, hardware-cursor cache,
	// per-frame metrics) lives in FrameCommitter; core.ts orchestrates layout
	// and hands it the composed frame.
	private readonly frameCommitter = new FrameCommitter(
		data => this.write(data),
		() => this._showHardwareCursor,
	);
	private layoutRoot: Component | null = null;
	private currentLayoutFrame: LayoutFrame | null = null;
	private paintedOverlayClickRects: Array<{
		rect: LayoutRect;
		onClick: () => void;
	}> = [];
	private scrollableComponent: Scrollable | null = null;
	private inputBarComponent: Component | null = null;
	private fixedBottomComponent: Component | null = null;
	private fixedAboveInputComponent: Component | null = null;

	private _showHardwareCursor = true;

	/** Optional callback invoked before each render pass. */
	private _onRenderBegin?: () => void;
	/** Optional callback invoked after each render pass completes. */
	private _onRenderEnd?: () => void;

	constructor(_outStream: NodeJS.WriteStream, showCursor = true) {
		super();
		this._showHardwareCursor = showCursor;
	}

	setOnRenderBegin(cb: () => void): void {
		this._onRenderBegin = cb;
	}

	setOnRenderEnd(cb: () => void): void {
		this._onRenderEnd = cb;
	}

	setShowHardwareCursor(enabled: boolean): void {
		this._showHardwareCursor = enabled;
		this.requestRender();
	}

	/** Hide the hardware cursor during streaming — the software cursor
	 * (CURSOR_MARKER in the input bar) is the only visible cursor, and having
	 * both fighting the terminal's blink cycle causes flicker. */
	setIsStreaming(isStreaming: boolean): void {
		this._showHardwareCursor = !isStreaming;
		this.frameCommitter.forceCursorRefresh();
		this.requestRender();
	}

	get scrollOffset(): number {
		return this._scrollOffsetInternal;
	}

	get isAtBottom(): boolean {
		if (!this.scrollableComponent) return true;
		return this.scrollableComponent.isAtBottom;
	}

	setFocus(component: Component | null): void {
		if (isFocusable(this.focusedComponent)) {
			(this.focusedComponent as Focusable).focused = false;
		}
		this.focusedComponent = component;
		if (isFocusable(component)) {
			(component as Focusable).focused = true;
		}
	}

	showOverlay(component: Component, options?: OverlayOptions): OverlayHandle {
		return this.overlays.show(component, options);
	}

	hideOverlay(): void {
		this.overlays.hideTop();
	}

	/** Move a pre-registered overlay's stack entry to the top so it paints
	 * over other overlays instead of staying pinned at its construction-time
	 * stack position. No-op if the component isn't on the stack. */
	bringToFront(component: Component): void {
		this.overlays.bringToFront(component);
	}

	/** Remove a specific overlay from the stack and restore focus to its pre-focus target. */
	removeOverlay(component: Component): void {
		this.overlays.remove(component);
	}

	addInputListener(
		listener: (
			data: string,
		) => { consume?: boolean; data?: string } | undefined,
	): () => void {
		this.inputListeners.add(listener);
		return () => {
			this.inputListeners.delete(listener);
		};
	}

	start(): void {
		this.started = true;
		this.stopped = false;

		// Keyboard input: process.stdin in raw mode (pi-style). The bridge child's
		// events arrive on its own stdout pipe, so stdin is dedicated to keys.
		this.wasRaw = process.stdin.isRaw ?? false;
		process.stdin.setEncoding("utf-8");
		if (process.stdin.setRawMode) {
			try {
				process.stdin.setRawMode(true);
			} catch (_e: unknown) {
				// raw mode unavailable (e.g. piped stdin) — keys won't work but the UI
				// still renders; degrade gracefully rather than crash.
			}
		}
		process.stdin.resume();
		this.stdinBuffer = new TerminalInputBuffer(sequence => {
			const normalized = normalizeKeyboardInput(sequence);
			logInputTrace("sequence", sequence, {
				normalizedHex: Buffer.from(normalized, "utf8").toString("hex"),
			});
			this.handleInput(normalized);
			this.requestRender(false, true);
		});
		this.stdinHandler = (data: string | Buffer) => {
			const str = Buffer.isBuffer(data) ? data.toString("utf-8") : data;
			logInputTrace("stdin", str);
			this.stdinBuffer?.process(str);
		};
		process.stdin.on("data", this.stdinHandler);

		// A resize lands between two frames' worth of `previousLines`, which were
		// diffed against the old termWidth/termHeight. Cell columns and row count
		// both shift, so patching the old buffer against new geometry can leave
		// stale glyphs at now-meaningless coordinates. Force a full repaint so
		// the next frame always redraws from a clean slate at the new size.
		this.resizeHandler = () => this.requestRender(true);
		process.stdout.on("resize", this.resizeHandler);

		// Enter alternate screen buffer + hide cursor + enable bracketed paste.
		// Push Kitty's disambiguate-escape-codes keyboard mode when supported.
		// Unsupported terminals safely ignore it; supporting terminals can then
		// report Ctrl+M separately from Enter as CSI 109;5u.
		// The alt screen gives us a fixed canvas to redraw each frame from the
		// home position. Bracketed paste makes the terminal wrap pasted text in
		// \x1b[200~ … \x1b[201~ so the app can distinguish paste from typed input.
		this.write("\x1b[?1049h\x1b[2J\x1b[H\x1b[?25l\x1b[?2004h\x1b[>1u");

		this.requestRender(true);
	}

	stop(): void {
		this.stopped = true;
		if (this.renderTimer) {
			clearTimeout(this.renderTimer);
			this.renderTimer = null;
		}
		this.disableMouse();
		// Show cursor + leave alternate screen + disable bracketed paste,
		// restoring the user's terminal.
		this.write("\x1b[<u\x1b[?25h\x1b[?1049l\x1b[?2004l");

		if (this.stdinHandler) {
			process.stdin.removeListener("data", this.stdinHandler);
			this.stdinHandler = null;
		}
		this.stdinBuffer?.destroy();
		this.stdinBuffer = null;
		if (this.resizeHandler) {
			process.stdout.removeListener("resize", this.resizeHandler);
			this.resizeHandler = null;
		}
		if (process.stdin.setRawMode) {
			try {
				process.stdin.setRawMode(this.wasRaw);
			} catch (_e: unknown) {
				// ignore
			}
		}
		process.stdin.pause();
	}

	requestRender(force = false, immediate = false): void {
		// Defer renders until we've entered the alternate screen buffer.
		// RequestRender during construction would output to stdout before
		// alt-screen + clear, overlapping with startup theme text.
		if (!this.started) return;
		if (force) this.frameCommitter.reset();
		if (immediate) this.renderImmediateRequested = true;
		if (this.renderRequested) {
			if (immediate && this.renderTimer) {
				clearTimeout(this.renderTimer);
				this.renderTimer = null;
				process.nextTick(() => this.scheduleRender());
			}
			return;
		}
		this.renderRequested = true;
		process.nextTick(() => this.scheduleRender());
	}

	/**
	 * Commit one frame synchronously at an interaction boundary. Use sparingly
	 * for Enter/loading acknowledgement; continuous streaming stays frame-paced.
	 */
	renderNow(): void {
		if (!this.started || this.stopped) return;
		if (this.renderTimer) {
			clearTimeout(this.renderTimer);
			this.renderTimer = null;
		}
		this.renderRequested = false;
		this.renderImmediateRequested = false;
		this.doRender();
		this.lastRenderFinishedAt = performance.now();
		if (this.renderRequested) this.scheduleRender();
	}
	/**
	 * Send a desktop notification via terminal escape sequences.
	 * Uses OSC 99 (Kitty) on confirmed Kitty/ghostty terminals,
	 * OSC 9 as fallback, and BEL on unsupported terminals.
	 */
	sendNotification(title: string, body: string): void {
		if (!this.started || this.stopped) return;
		// Skip if running in a headless / non-TTY environment.
		if (!process.stdout.isTTY) return;
		// Build an OSC 99 notification (Kitty / modern terminals).
		// Format: \x1b]99;title<body>\x07
		// On terminals that don't support OSC 99, this is harmlessly ignored.
		// biome-ignore lint/suspicious/noControlCharactersInRegex: Terminal rendering intentionally recognizes ANSI control bytes.
		const escapedTitle = title.replace(/[\x00-\x1f\x7f-\x9f]/gu, "");
		// biome-ignore lint/suspicious/noControlCharactersInRegex: Terminal rendering intentionally recognizes ANSI control bytes.
		const escapedBody = body.replace(/[\x00-\x1f\x7f-\x9f]/gu, "");
		const notification = `\x1b]99;${escapedTitle};${escapedBody}\x07`;
		try {
			process.stdout.write(notification);
		} catch {
			// Silently ignore write errors
		}
	}

	private scheduleRender(): void {
		if (this.stopped || this.renderTimer || !this.renderRequested) return;
		// Pace from the end of the previous frame. Measuring from frame start made
		// expensive streaming frames schedule their successor immediately, creating
		// bursts of layout work and terminal writes that could starve input handling.
		const elapsed = performance.now() - this.lastRenderFinishedAt;
		const delay = this.renderImmediateRequested ? 0 : Math.max(0, 16 - elapsed);
		this.renderTimer = setTimeout(() => {
			this.renderTimer = null;
			if (this.stopped || !this.renderRequested) return;
			this.renderRequested = false;
			this.renderImmediateRequested = false;
			this.doRender();
			this.lastRenderFinishedAt = performance.now();
			if (this.renderRequested) this.scheduleRender();
		}, delay);
	}

	// Lines moved per wheel tick. Kept small so a single notch reads as a
	// glide rather than a jump; fast spins still move proportionally further
	// because multiple ticks batched into one stdin chunk are coalesced below.
	private static readonly WHEEL_STEP = 2;

	private handleInput(data: string): void {
		const hasVisibleOverlay = this.overlays.entries.some(entry => {
			if (entry.hidden) return false;
			if (
				"visible" in entry.component &&
				typeof (entry.component as { visible?: unknown }).visible === "boolean"
			) {
				return (entry.component as { visible: boolean }).visible;
			}
			return true;
		});

		// Handle SGR mouse events: \x1b[<button;column;row(M|m). A single stdin read
		// can batch several wheel ticks; coalesce them into one scroll so fast wheel
		// spins move proportionally without queuing a render per tick.
		const mouse = parseSgrMouseInput(data);
		if (mouse) {
			const selection = this.frameCommitter.selection;
			for (const { column, row, type } of mouse.pointers) {
				if (type === "press") {
					this.selectionDismissClick = selection.active;
					this.mousePressContext = {
						frame: this.currentLayoutFrame,
						rects: [...this.paintedOverlayClickRects],
					};
					selection.press(column, row);
					this.requestRender();
					continue;
				}
				if (type === "move") {
					selection.move(column, row);
					this.requestRender();
					continue;
				}
				const selected = selection.release(column, row);
				const clickContext = this.mousePressContext;
				this.mousePressContext = null;
				if (selected !== null) {
					if (selected) this.write(selectionClipboardSequence(selected));
					this.requestRender();
					continue;
				}
				if (this.selectionDismissClick) {
					this.selectionDismissClick = false;
					continue;
				}
				if (!clickContext) continue;
				if (this.layoutRoot) {
					this.routeClick(column, row, hasVisibleOverlay, clickContext);
				} else if (
					!hasVisibleOverlay &&
					row >= 0 &&
					row < this._viewportHeight
				) {
					this.scrollableComponent?.handleMouse?.(column, row);
				}
			}

			// Apply coalesced scrolling, then route any trailing keyboard input.
			if (mouse.wheel.ticks !== 0) {
				selection.clear();
				this.mousePressContext = null;
				if (this.layoutRoot) {
					// ScrollView.scrollBy: positive moves toward the end (down),
					// negative toward the start (up) — same sign as `net` already
					// uses (wheel up is -1, wheel down is +1), so no negation here.
					const delta = mouse.wheel.ticks * TUI.WHEEL_STEP;
					this.routeWheel(mouse.wheel.column, mouse.wheel.row, delta);
				} else if (mouse.wheel.ticks > 0) {
					this.scrollDown(mouse.wheel.ticks * TUI.WHEEL_STEP);
				} else {
					this.scrollUp(-mouse.wheel.ticks * TUI.WHEEL_STEP);
				}
			}
			if (mouse.consumedLength < data.length) {
				this.handleInput(data.slice(mouse.consumedLength));
			}
			return;
		}

		if (this.frameCommitter.selection.active) {
			const selected = this.frameCommitter.selection.text();
			this.frameCommitter.selection.clear();
			this.requestRender();
			// Copy selected text rather than interrupting the current run.
			if (data === "\x03") {
				if (selected) this.write(selectionClipboardSequence(selected));
				return;
			}
			if (data === "\x1b") return;
		}

		// Fast repeated key presses (PageUp/PageDown/Home/End, held or double-
		// tapped) are routinely coalesced by SSH/tmux/mosh into one stdin chunk.
		// Every branch below matches a single sequence with strict equality, so
		// an unsplit multi-sequence chunk (e.g. "\x1b[6~\x1b[6~") would fail every
		// check and fall through unhandled. Replay recognized navigation
		// sequences one at a time when the whole chunk is made of 2+ of them.
		// Arrow keys are excluded — input-bar.ts already splits and handles a
		// pure arrow-key batch with input/history-navigation semantics.
		const navBatch = splitNavigationBatch(data);
		if (navBatch) {
			for (const key of navBatch) this.handleInput(key);
			return;
		}

		// Scroll keys are global in coding-agent TUIs: the transcript can move while
		// the prompt keeps focus. Plain arrows remain input/history navigation.
		// But if any overlay is visible, skip scrolling so the overlay gets first
		// crack at the keys (e.g. reasoner selector, plugin manager).
		const primaryScrollView = this.layoutRoot
			? this.currentLayoutFrame?.primaryScrollView
			: undefined;
		if (!hasVisibleOverlay && (this.scrollableComponent || primaryScrollView)) {
			const pageStep = Math.max(4, Math.floor(this._viewportHeight * 0.8));
			if (data === "\x1b[5~") {
				if (primaryScrollView) primaryScrollView.scrollBy(-pageStep);
				else this.scrollUp(pageStep);
				this.requestRender();
				return;
			}
			if (data === "\x1b[6~") {
				if (primaryScrollView) primaryScrollView.scrollBy(pageStep);
				else this.scrollDown(pageStep);
				this.requestRender();
				return;
			}
			if (
				data === "\x1b[1;5H" ||
				(data === "\x1b[H" && !this.isInputFocused())
			) {
				if (primaryScrollView) primaryScrollView.scrollToStart();
				else this.scrollToTop();
				this.requestRender();
				return;
			}
			if (
				data === "\x1b[1;5F" ||
				(data === "\x1b[F" && !this.isInputFocused())
			) {
				if (primaryScrollView) primaryScrollView.scrollToEnd();
				else this.scrollToBottom();
				this.requestRender();
				return;
			}

			// Handle arrow scrolling when not focused on input bar.
			const isInputFocused = this.focusedComponent === this.inputBarComponent;
			if (!isInputFocused) {
				if (data === "\x1b[A" || data === "\x1bOA") {
					/* Up arrow */
					if (primaryScrollView) primaryScrollView.scrollBy(-1);
					else this.scrollUp(1);
					this.requestRender();
					return;
				}
				if (data === "\x1b[B" || data === "\x1bOB") {
					/* Down arrow */
					if (primaryScrollView) primaryScrollView.scrollBy(1);
					else this.scrollDown(1);
					this.requestRender();
					return;
				}
				if (data === "\x1b[H" || data === "\x1bOH") {
					/* Home */
					if (primaryScrollView) primaryScrollView.scrollToStart();
					else this.scrollToTop();
					this.requestRender();
					return;
				}
				if (data === "\x1b[F" || data === "\x1bOF") {
					/* End */
					if (primaryScrollView) primaryScrollView.scrollToEnd();
					else this.scrollToBottom();
					this.requestRender();
					return;
				}
			}
		}
		for (const listener of this.inputListeners) {
			const result = listener(data);
			if (result?.consume) return;
		}
		// Fallback for overlays not owned by an application-level listener.
		if (data === "\x1b" && this.overlays.entries.length > 0) {
			const top = this.overlays.entries.at(-1);
			if (!top) return;
			const comp = top.component;
			if (
				!top.hidden &&
				"handleInput" in comp &&
				typeof (comp as Record<string, unknown>).handleInput === "function"
			) {
				const action = (
					(comp as Record<string, unknown>).handleInput as (
						d: string,
					) => unknown
				)(data);
				const actionObj = action as { type?: string } | null;
				if (actionObj?.type === "close" || actionObj?.type === "cancel") {
					this.removeOverlay(top.component);
					return;
				}
			}
		}
		this._onRenderBegin?.();
		if (this.focusedComponent && "handleInput" in this.focusedComponent) {
			(
				this.focusedComponent as { handleInput: (data: string) => void }
			).handleInput(data);
		}
	}

	private doRender(): void {
		this._onRenderBegin?.();
		if (this.stopped) return;
		try {
			this._doRenderInner();
		} catch (err) {
			// Render crash: print a minimal error and fall back to a blank
			// screen so the terminal is left in a usable state rather than
			// showing corrupted escape sequences.
			const msg = err instanceof Error ? err.message : String(err);
			this.frameCommitter.reset();
			// Close every state the renderer may have left open, clear the
			// potentially partial frame, and leave a visible cursor. The next
			// render starts from an invalidated cache and therefore repaints.
			// Show the error PROMINENTLY on screen before clearing, so the user can
			// see exactly what went wrong (especially useful for diagnosing
			// "everything goes blank" issues during tool rendering).
			const stackLines =
				(err as Error).stack
					?.split("\n")
					.slice(1, 5)
					.map(l => l.trim())
					.join("\n        ") ?? "(no stack)";
			const tName = (() => {
				try {
					return theme.name;
				} catch {
					return "not-initialized";
				}
			})();
			const tMode = (() => {
				try {
					return theme.mode;
				} catch {
					return "not-initialized";
				}
			})();
			const errorBanner =
				`\x1b[?25l` +
				`\x1b[38;5;196m╔══════════════════════════════════════════════════════════════╗\n` +
				`\x1b[38;5;196m║\x1b[38;5;203m TUI Render Crash\x1b[38;5;196m                                       ║\n` +
				`\x1b[38;5;196m╠══════════════════════════════════════════════════════════════╣\n` +
				`\x1b[38;5;196m║\x1b[38;5;229m Error: \x1b[38;5;220m${msg}\x1b[0m\x1b[38;5;196m                                         ║\n` +
				`\x1b[38;5;196m╠══════════════════════════════════════════════════════════════╣\n` +
				`\x1b[38;5;196m║\x1b[38;5;244m Stack (first 3 frames):\x1b[0m\x1b[38;5;196m                                 ║\n` +
				`\x1b[38;5;196m║\x1b[38;5;244m     ${stackLines.split("\n").join("\x1b[38;5;196m║\x1b[38;5;244m     ")}\x1b[0m\x1b[38;5;196m║\n` +
				`\x1b[38;5;196m╠══════════════════════════════════════════════════════════════╣\n` +
				`\x1b[38;5;196m║\x1b[38;5;244m Theme: ${tName}  |  Mode: ${tMode}\x1b[0m\x1b[38;5;196m          ║\n` +
				`\x1b[38;5;196m╚══════════════════════════════════════════════════════════════╝\n` +
				`\x1b[?25h`;
			process.stdout.write(errorBanner);
			process.stderr.write(
				`\x1b[?2026l\x1b]8;;\x1b\\\x1b[2J\x1b[H\x1b[?25h${errorBanner}`,
			);
			// eslint-disable-next-line no-console
			console.error("TUI render crash:", err);
		} finally {
			this._onRenderEnd?.();
		}
	}

	private _doRenderInner(): void {
		const frameStartedAt = performance.now();
		const termWidth = Math.max(1, process.stdout.columns || 80);
		const termHeight = Math.max(1, process.stdout.rows || 24);

		if (this.layoutRoot) {
			this._doRenderInnerLayoutEngine(
				this.layoutRoot,
				termWidth,
				termHeight,
				frameStartedAt,
			);
			return;
		}

		let inputLines: string[];
		try {
			inputLines = this.inputBarComponent
				? this.inputBarComponent.render(termWidth)
				: [" ".repeat(termWidth)];
		} catch (_e: unknown) {
			inputLines = [" ".repeat(termWidth)];
		}

		let statusLines: string[];
		try {
			statusLines = this.fixedBottomComponent
				? this.fixedBottomComponent.render(termWidth)
				: [" ".repeat(termWidth)];
		} catch (_e: unknown) {
			statusLines = [" ".repeat(termWidth)];
		}

		const inputHeight = Math.max(1, inputLines.length);
		const statusHeight = Math.max(1, statusLines.length);

		// Optional pinned region above the input bar (todo list). Zero lines = hidden.
		let aboveInputLines: string[] = [];
		try {
			aboveInputLines = this.fixedAboveInputComponent
				? this.fixedAboveInputComponent.render(termWidth)
				: [];
		} catch (_e: unknown) {
			aboveInputLines = [];
		}
		// Interactive selectors participate in the fixed composer stack instead
		// of floating over transcript content. This matches pinned TODO/queue
		// behavior and keeps the selector physically attached to the input.
		aboveInputLines.push(...this.renderAboveInputOverlays(termWidth));
		const aboveInputHeight = aboveInputLines.length;

		// Fixed layout: transcript + divider + [pinned + divider] + input bar + divider + status footer.
		const transcriptHeight = Math.max(
			1,
			termHeight - 2 - aboveInputHeight - inputHeight - statusHeight,
		);
		const transcriptWidth = termWidth;

		// Build output lines with fixed layout
		const lines: string[] = [];

		// 1. Transcript area (scrollable)
		if (this.scrollableComponent) {
			(
				this.scrollableComponent as unknown as {
					setViewportHeight: (h: number) => void;
				}
			).setViewportHeight(transcriptHeight);
			this._viewportHeight = transcriptHeight;
			let transcriptLines: string[];
			try {
				transcriptLines = this.scrollableComponent.render(transcriptWidth);
			} catch (_e: unknown) {
				// Component render failed — fill with safe placeholder
				transcriptLines = Array(transcriptHeight)
					.fill(0)
					.map(() => " ".repeat(transcriptWidth));
			}
			const totalLines = Math.max(
				transcriptLines.length,
				this.scrollableComponent.totalHeight,
			);
			const maxScroll = Math.max(0, totalLines - transcriptHeight);
			// Use scrollable component's scrollOffset (set during render by scrollToBottom)
			const comp = this.scrollableComponent as Scrollable;
			const scrollOff = Math.min(maxScroll, Math.max(0, comp.scrollOffset));
			const visibleLines = (comp as unknown as { rendersViewport?: boolean })
				.rendersViewport
				? transcriptLines
				: transcriptLines.slice(scrollOff, scrollOff + transcriptHeight);

			// Pad transcript to fill its slot
			while (lines.length < transcriptHeight) {
				lines.push(
					lines.length < visibleLines.length
						? visibleLines[lines.length]
						: " ".repeat(termWidth),
				);
			}
		} else {
			// Fill transcript area with spaces
			for (let i = 0; i < transcriptHeight; i++) {
				lines.push(" ".repeat(termWidth));
			}
		}

		// 2. Separator line above input
		lines.push(`\x1b[38;5;236m${"─".repeat(termWidth)}\x1b[0m`);

		// 2b. Pinned region above input (todo list), when present
		for (let i = 0; i < aboveInputHeight; i++) {
			lines.push(aboveInputLines[i] || " ".repeat(termWidth));
		}

		// 3. Input bar (fixed)
		for (let i = 0; i < inputHeight; i++) {
			lines.push(inputLines[i] || " ".repeat(termWidth));
		}

		// 4. Separator line below input
		lines.push(`\x1b[38;5;236m${"─".repeat(termWidth)}\x1b[0m`);

		// 5. Status bar (fixed, at bottom)
		for (let i = 0; i < statusHeight; i++) {
			lines.push(statusLines[i] || " ".repeat(termWidth));
		}

		// Pad to termHeight if needed
		while (lines.length < termHeight) {
			lines.push(" ".repeat(termWidth));
		}

		// Compose overlays (slash popup, etc.)
		const finalLines = this.composeOverlays(
			lines,
			termWidth,
			termHeight,
			transcriptHeight,
		);
		// Park the hardware cursor at the input's edit position (under the
		// visible InputBar cursor). Falls back to the input line's first column
		// only if no marker was emitted, which keeps the cursor off the footer.
		const fallbackRow = Math.min(
			termHeight,
			transcriptHeight + 2 + aboveInputHeight,
		);
		this.frameCommitter.commit(
			finalLines,
			termWidth,
			termHeight,
			frameStartedAt,
			fallbackRow,
		);
	}

	private _doRenderInnerLayoutEngine(
		root: Component,
		termWidth: number,
		termHeight: number,
		frameStartedAt: number,
	): void {
		// _commitFrame never writes the physical last column (avoids terminal
		// autowrap on write) — see renderWidth there. Lay out one column
		// narrower so nothing, including a full-width ScrollView's scrollbar,
		// ever targets that reserved column; pad back out to termWidth after,
		// matching what the legacy fixed layout always produced.
		const layoutWidth = Math.max(1, termWidth - 1);
		let frame: LayoutFrame;
		try {
			frame = renderLayoutFrame(root, layoutWidth, termHeight, () =>
				this.requestRender(),
			);
		} catch (e) {
			// eslint-disable-next-line no-console
			console.error("[layout-engine] renderLayoutFrame failed:", e);
			// Re-throw so the doRender crash handler shows the visible error banner.
			// This lets the user see exactly what broke instead of a blank screen.
			throw e;
		}
		this.currentLayoutFrame = frame;
		this._viewportHeight =
			frame.primaryScrollView?.viewportHeight ?? termHeight;
		const paddedLines = frame.lines.map(line => `${line} `);

		// composeOverlays' transcriptHeight parameter only feeds center/bottom
		// anchor math for non-aboveInput overlays; the primary scroll view's
		// viewport height is the layout-engine equivalent of "the transcript
		// area" those overlays float over.
		const finalLines = this.composeOverlays(
			paddedLines,
			termWidth,
			termHeight,
			this._viewportHeight,
		);
		this.frameCommitter.commit(
			finalLines,
			termWidth,
			termHeight,
			frameStartedAt,
			termHeight,
		);
	}

	getLastRenderMetrics(): RendererMetrics {
		return this.frameCommitter.lastRenderMetrics;
	}

	private composeOverlays(
		lines: string[],
		termWidth: number,
		termHeight: number,
		_transcriptHeight: number,
	): string[] {
		const result = [...lines];
		this.paintedOverlayClickRects = [];

		const visibleEntries = this.overlays.entries.filter(e => {
			if (e.options?.anchor === "aboveInput") return false;
			if (e.hidden) return false;
			if (e.options?.visible && !e.options.visible(termWidth, termHeight)) {
				return false;
			}
			// Also check component's visible property if it has one
			if (
				"visible" in e.component &&
				typeof (e.component as { visible?: unknown }).visible === "boolean"
			) {
				return (e.component as { visible: boolean }).visible;
			}
			return true;
		});

		for (const entry of visibleEntries) {
			const opt = entry.options ?? {};
			const leftAligned = opt.align === "left";

			// ── Resolve margin ─────────────────────────────────────────────
			const margin =
				typeof opt.margin === "number"
					? {
							top: opt.margin,
							right: opt.margin,
							bottom: opt.margin,
							left: opt.margin,
						}
					: (opt.margin ?? {});
			const marginLeft = Math.max(0, margin.left ?? 0);
			const marginRight = Math.max(0, margin.right ?? 0);
			const availWidth = Math.max(1, termWidth - marginLeft - marginRight);

			// ── Resolve width ──────────────────────────────────────────────
			let width = leftAligned
				? availWidth
				: (parseSizeValue(opt.width, termWidth) ?? Math.min(80, availWidth));
			if (opt.minWidth) width = Math.max(width, opt.minWidth);
			if (!leftAligned) {
				width = Math.max(40, Math.min(width, availWidth));
			}

			// ── Render at computed width ───────────────────────────────────
			const overlayLines = entry.component.render(Math.max(1, width));

			// ── Resolve maxHeight ──────────────────────────────────────────
			const maxHeight = parseSizeValue(opt.maxHeight, termHeight);
			const overlayHeight =
				maxHeight !== undefined
					? Math.min(overlayLines.length, maxHeight)
					: overlayLines.length;

			// ── Resolve position ───────────────────────────────────────────
			let row: number;
			let col: number;

			if (opt.row !== undefined) {
				const absRow = parseSizeValue(opt.row, termHeight);
				row = absRow !== undefined ? Math.max(0, absRow) : 0;
			} else {
				const anchor = (opt.anchor ?? "center") as OverlayAnchor;
				switch (anchor) {
					case "top":
					case "top-left":
					case "top-center":
					case "top-right":
						row = 0;
						break;
					case "bottom":
					case "bottom-left":
					case "bottom-center":
					case "bottom-right":
						row = Math.max(0, termHeight - overlayHeight);
						break;
					case "center":
					case "left-center":
					case "right-center":
						row = Math.max(0, Math.floor((termHeight - overlayHeight) / 2));
						break;
					default:
						row = 0;
				}
				row += (margin.top ?? 0) + (opt.offsetY ?? 0);
			}

			if (opt.col !== undefined) {
				const absCol = parseSizeValue(opt.col, termWidth);
				col = absCol !== undefined ? Math.max(0, absCol) : marginLeft;
			} else {
				const anchor = (opt.anchor ?? "center") as OverlayAnchor;
				switch (anchor) {
					case "top-left":
					case "left-center":
					case "bottom-left":
						col = marginLeft;
						break;
					case "top-right":
					case "right-center":
					case "bottom-right":
						col = termWidth - marginRight - width;
						break;
					default: // center, top-center, bottom-center
						col = marginLeft + Math.floor((availWidth - width) / 2);
				}
				col += opt.offsetX ?? 0;
			}

			// Clamp to terminal bounds
			row = Math.max(0, Math.min(row, termHeight - overlayHeight));
			col = Math.max(0, Math.min(col, termWidth - width));

			for (let i = 0; i < overlayHeight; i++) {
				const idx = row + i;
				if (idx >= 0 && idx < result.length) {
					result[idx] = compositeTuiLine(
						result[idx] ?? "",
						overlayLines[i] || "",
						col,
						width,
						termWidth,
					);
				}
			}

			if (entry.options?.onClick) {
				this.paintedOverlayClickRects.push({
					rect: {
						x: col,
						y: row,
						width,
						height: overlayHeight,
					},
					onClick: entry.options.onClick,
				});
			}
		}

		return result;
	}

	private renderAboveInputOverlays(termWidth: number): string[] {
		const entries = this.overlays.entries.filter(entry => {
			if (entry.hidden || entry.options?.anchor !== "aboveInput") return false;
			if (entry.options?.visible) {
				// For aboveInput overlays, always pass a large height since they float above input
				if (!entry.options.visible(termWidth, termWidth * 10)) return false;
			}
			if (
				"visible" in entry.component &&
				typeof (entry.component as { visible?: unknown }).visible === "boolean"
			) {
				return (entry.component as { visible: boolean }).visible;
			}
			return true;
		});
		if (entries.length === 0) return [];

		// Only the most recently focused selector owns the composer region.
		const entry = entries.reduce((latest, candidate) =>
			candidate.focusOrder > latest.focusOrder ? candidate : latest,
		);
		const width = Math.max(1, termWidth - 1);
		const rendered = entry.component.render(width);
		const maxHeight =
			parseSizeValue(entry.options?.maxHeight, 200) ?? rendered.length;
		return rendered.slice(0, maxHeight).map(line => {
			const clamped = clampLineToWidth(line, width);
			return (
				clamped + " ".repeat(Math.max(0, termWidth - visibleWidth(clamped)))
			);
		});
	}

	private write(data: string): void {
		try {
			process.stdout.write(data);
		} catch (_e: unknown) {
			// Silently ignore write errors
		}
	}

	// ── Layout root ───────────────────────────────────────────────────────
	// When set, _doRenderInner() builds the frame through the constrained
	// layout engine (rendering/layout.ts) instead of the hand-assembled
	// transcript/separator/pinned/input/status block below. Regions are then
	// whatever Flex/ScrollView tree the caller composes.

	setLayoutRoot(component: Component | null): void {
		this.layoutRoot = component;
		this.currentLayoutFrame = null;
		this.requestRender();
	}

	private aboveInputOverlaysComponent: Component | undefined;

	/**
	 * Stable Component wrapping renderAboveInputOverlays() — the most-
	 * recently-focused `anchor: "aboveInput"` overlay (slash popup, file
	 * mention, plugin/MCP manager). Lets a layout-engine stack entry pick up
	 * the same "one active picker, most-recent-focus-wins" behavior the
	 * legacy fixed layout renders inline.
	 */
	getAboveInputOverlaysComponent(): Component {
		if (!this.aboveInputOverlaysComponent) {
			this.aboveInputOverlaysComponent = {
				render: (width: number) => this.renderAboveInputOverlays(width),
			};
		}
		return this.aboveInputOverlaysComponent;
	}

	// ── Scroll controls ───────────────────────────────────────────────────

	setScrollableComponent(comp: Scrollable | null): void {
		this.scrollableComponent = comp;
	}

	setInputBarComponent(comp: Component | null): void {
		this.inputBarComponent = comp;
	}

	setFixedBottomComponent(comp: Component | null): void {
		this.fixedBottomComponent = comp;
	}

	// Pinned region rendered directly above the input bar (e.g. the todo list).
	// Renders nothing when the component returns no lines.
	setFixedAboveInputComponent(comp: Component | null): void {
		this.fixedAboveInputComponent = comp;
	}

	/**
	 * Route a wheel event through the committed layout frame: hit-test at
	 * (column, row), offer `delta` to each ScrollView found there deepest-first,
	 * and stop once one consumes it unless it opts into `overscroll: "chain"`.
	 * Falls back to the frame's primary ScrollView if nothing under the
	 * pointer consumed the delta — mirrors the legacy scrollUp/scrollDown
	 * behavior where wheel input always reaches the transcript even when the
	 * pointer sits over a non-scrollable dock row.
	 */
	private routeWheel(column: number, row: number, delta: number): void {
		const frame = this.currentLayoutFrame;
		if (!frame) return;
		const hitScrollViews = getScrollViewsAt(frame, column, row);
		let remaining = delta;
		const seen = new Set<unknown>();
		for (const scrollView of hitScrollViews) {
			seen.add(scrollView);
			remaining = scrollView.scrollBy(remaining);
			if (remaining === 0 || scrollView.overscroll === "contain") break;
		}
		const primary = frame.primaryScrollView;
		if (remaining !== 0 && primary && !seen.has(primary))
			primary.scrollBy(remaining);
		this.requestRender();
	}

	/**
	 * Route a left-click in layout-engine mode. Overlay click regions (e.g.
	 * the "new output below" indicator) are checked first and work regardless
	 * of what else is visible, since they're cosmetic, non-modal affordances.
	 * Otherwise, when no modal overlay is capturing input, hit-test the
	 * primary ScrollView's child for a `handleMouse` capability (mirrors the
	 * legacy scrollableComponent?.handleMouse? path) — the click row is
	 * translated to content-relative coordinates using that component's own
	 * painted box, since content now renders at full unbounded height and is
	 * clipped by the ScrollView rather than self-clipped.
	 */
	private routeClick(
		column: number,
		row: number,
		hasVisibleOverlay: boolean,
		context: MouseClickContext = {
			frame: this.currentLayoutFrame,
			rects: this.paintedOverlayClickRects,
		},
	): boolean {
		for (const { rect, onClick } of context.rects) {
			if (
				column >= rect.x &&
				column < rect.x + rect.width &&
				row >= rect.y &&
				row < rect.y + rect.height
			) {
				onClick();
				this.requestRender();
				return true;
			}
		}
		if (hasVisibleOverlay) return false;
		const frame = context.frame;
		const primary = frame?.primaryScrollView;
		if (!frame || !primary) return false;
		const child = primary.contentComponent;
		if (!("handleMouse" in child)) return false;
		const box = getComponentBoxAt(frame, child, column, row);
		if (!box) return false;
		// box.rect.y already bakes in the ScrollView's scroll offset (layout.ts
		// translates the child box to y - scrollTop), so the click row only
		// needs the box's own origin subtracted — adding scrollTop again would
		// double-count it and hit the wrong content row entirely.
		const contentRow = row - box.rect.y;
		const contentColumn = column - box.rect.x;
		const handled = (
			child as unknown as { handleMouse: (c: number, r: number) => boolean }
		).handleMouse(contentColumn, contentRow);
		if (handled) this.requestRender();
		return handled;
	}

	private scrollUp(lines: number): void {
		if (!this.scrollableComponent) return;
		this.scrollableComponent.scroll(lines);
		this.requestRender();
	}

	private scrollDown(lines: number): void {
		if (!this.scrollableComponent) return;
		this.scrollableComponent.scroll(-lines);
		this.requestRender();
	}

	private scrollToTop(): void {
		if (!this.scrollableComponent) return;
		this.scrollableComponent.scrollOffset = 0;
		this.requestRender();
	}

	scrollToBottom(): void {
		if (!this.scrollableComponent) return;
		this.scrollableComponent.scrollToBottom();
		this.requestRender();
	}

	// ── Mouse tracking ───────────────────────────────────────────────────────────

	private mouseEnabled = false;
	private selectionDismissClick = false;
	private mousePressContext: MouseClickContext | null = null;

	enableMouse(): void {
		if (this.mouseEnabled) return;
		this.write("\x1b[?1006h"); // SGR mouse encoding
		this.write("\x1b[?1002h"); // button motion for drag selection, plus clicks and wheel
		this.mouseEnabled = true;
	}

	disableMouse(): void {
		if (!this.mouseEnabled) return;
		this.write("\x1b[?1002l\x1b[?1000l");
		this.write("\x1b[?1006l");
		this.frameCommitter.selection.clear();
		this.mouseEnabled = false;
	}

	private isInputFocused(): boolean {
		return this.focusedComponent === this.inputBarComponent;
	}
}

// ── Shared renderer surface ──────────────────────────────────────────────────
// The narrow slice of TUI that app/*.ts "Ctx" interfaces actually call
// (verified by grep: requestRender, renderNow, addInputListener, showOverlay,
// removeOverlay, bringToFront). TUI implements this structurally, so
// app/*.ts code depends on this narrow surface instead of importing TUI's
// full API.
export interface TuiHandle {
	requestRender(force?: boolean, immediate?: boolean): void;
	renderNow(): void;
	addInputListener(
		listener: (
			data: string,
		) => { consume?: boolean; data?: string } | undefined,
	): () => void;
	showOverlay(
		component: Component,
		options?: OverlayOptions,
	): {
		hide: () => void;
		setHidden: (hidden: boolean) => void;
		focus: () => void;
	};
	removeOverlay(component: Component): void;
	bringToFront(component: Component): void;
	setShowHardwareCursor(enabled: boolean): void;
	setIsStreaming(isStreaming: boolean): void;
	sendNotification(title: string, body: string): void;
}
