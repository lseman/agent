import { expect, test } from "bun:test";
import { TUI } from "../terminal/core.ts";
import type { FrameCommitter } from "../terminal/frame-committer.ts";
import {
	parseSgrMouseInput,
	TerminalInputBuffer,
} from "../terminal/input/protocol.ts";
import {
	MouseSelection,
	selectionClipboardSequence,
} from "../terminal/mouse-selection.ts";
import { CURSOR_MARKER, visibleWidth } from "../terminal/primitives.ts";

const initial = ["first line", "second line", "third line"];
function selection() {
	const value = new MouseSelection();
	value.render(initial, 20, 3);
	return value;
}

test("plain drag selects and highlights visible text, then clears without changing content", () => {
	const value = selection();
	value.press(1, 0);
	value.move(4, 0);
	expect(value.text()).toBe("irst");
	expect(value.render(initial, 20, 3)[0]).toContain("\x1b[7mi\x1b[27m");
	expect(value.release(4, 0)).toBe("irst");
	expect(value.active).toBe(true);
	value.clear();
	expect(value.render(initial, 20, 3)).toBe(initial);
});

test("forward and backward multiline drags copy identical text without padded row endings", () => {
	for (const reverse of [false, true]) {
		const value = selection();
		value.press(reverse ? 2 : 6, reverse ? 2 : 0);
		expect(value.release(reverse ? 6 : 2, reverse ? 0 : 2)).toBe(
			"line\nsecond line\nthi",
		);
	}
});

test("clicks and orphan motion do not become selections", () => {
	const value = selection();
	value.move(4, 0);
	expect(value.active).toBe(false);
	value.press(2, 0);
	expect(value.release(2, 0)).toBeNull();
	expect(value.active).toBe(false);
});

test("styled wide graphemes and hyperlinks copy as plain text, with no cursor marker", () => {
	const value = new MouseSelection();
	const lines = [
		`\x1b[31mA界é👩‍💻Z\x1b[0m${CURSOR_MARKER}`,
		"\x1b]8;;https://example.test\x1b\\link\x1b]8;;\x1b\\",
	];
	value.render(lines, 20, 2);
	value.press(2, 0); // continuation cell of 界
	expect(value.release(5, 0)).toBe("界é👩‍💻");
	const highlighted = value.render(lines, 20, 2)[0] ?? "";
	expect(visibleWidth(highlighted)).toBe(visibleWidth(lines[0] ?? ""));
	expect(highlighted).toContain("\x1b[31m");
	value.clear();
	value.render(lines, 20, 2);
	value.press(0, 1);
	expect(value.release(3, 1)).toBe("link");
});

test("streaming cannot replace text under a drag; clearing catches up and resizing cancels", () => {
	const value = selection();
	value.press(0, 0);
	value.move(4, 0);
	const changed = ["new output", "new second", "new third"];
	expect(Bun.stripANSI(value.render(changed, 20, 3)[0] ?? "")).toBe(
		"first line",
	);
	expect(value.release(4, 0)).toBe("first");
	value.clear();
	expect(value.render(changed, 20, 3)).toBe(changed);
	value.press(0, 0);
	value.move(3, 0);
	value.render(changed, 10, 3);
	expect(value.active).toBe(false);
});

test("coordinates clamp to the viewport and image control payloads are never copied", () => {
	const value = new MouseSelection();
	value.render(["hello", "\x1b_Gpayload\x1b\\", "world"], 5, 3);
	value.press(-5, -4);
	expect(value.release(999, 999)).toBe("hello\n\nworld");
});

test("clipboard output base64-encodes Unicode and supports tmux passthrough", () => {
	const plain = selectionClipboardSequence("界\nselected", {});
	expect(plain).toBe(
		`\x1b]52;c;${Buffer.from("界\nselected").toString("base64")}\x07`,
	);
	expect(selectionClipboardSequence("copy", { TMUX: "session" })).toBe(
		`\x1bPtmux;\x1b\x1b]52;c;Y29weQ==\x07\x1b\\`,
	);
});

test("fragmented mouse press, motion and release survive the real input buffer", () => {
	const events: unknown[] = [];
	const input = new TerminalInputBuffer(data =>
		events.push(...(parseSgrMouseInput(data)?.pointers ?? [])),
	);
	input.process("\x1b[<0;2");
	input.process(";1M\x1b[<32;5;1M\x1b[<0;5;");
	input.process("1m");
	input.destroy();
	expect(events).toEqual([
		{ type: "press", column: 1, row: 0 },
		{ type: "move", column: 4, row: 0 },
		{ type: "release", column: 4, row: 0 },
	]);
});

test("malformed mouse prefixes are not mistaken for consumed input", () => {
	expect(parseSgrMouseInput("\x1b[<garbage")).toBeNull();
});

test("core routes a drag to highlight/copy, a click to its target, and wheel/keys normally", () => {
	let output = "";
	let clicks = 0;
	let wheel = 0;
	let interrupted = false;
	const keys: string[] = [];
	const tui = new TUI(process.stdout);
	// Exercise the actual private input router and shared frame diff without a terminal.
	const driver = tui as unknown as {
		frameCommitter: FrameCommitter;
		layoutRoot: { render(): string[] };
		handleInput(data: string): void;
		write(data: string): void;
		routeClick(): boolean;
		routeWheel(_column: number, _row: number, delta: number): boolean;
	};
	driver.write = data => {
		output += data;
	};
	driver.routeClick = () => {
		clicks++;
		return true;
	};
	driver.routeWheel = (_column, _row, delta) => {
		wheel += delta;
		return true;
	};
	driver.layoutRoot = { render: () => initial };
	tui.addInputListener(data => {
		keys.push(data);
		if (data === "\x03") interrupted = true;
		return { consume: true };
	});
	const commit = () =>
		driver.frameCommitter.commit(initial, 21, 3, performance.now(), 1);
	commit();
	output = "";
	driver.handleInput("\x1b[<0;2;1M");
	expect(clicks).toBe(0);
	driver.handleInput("\x1b[<32;5;1M");
	commit();
	expect(output).toContain("\x1b[7mi\x1b[27m");
	driver.handleInput("\x1b[<0;5;1m");
	expect(clicks).toBe(0);
	expect(output).toContain(selectionClipboardSequence("irst"));
	driver.handleInput("\x03");
	expect(interrupted).toBe(false);
	driver.handleInput("\x03");
	expect(interrupted).toBe(true);
	driver.handleInput("\x1b[<0;2;1M\x1b[<0;2;1m");
	expect(clicks).toBe(1);
	driver.handleInput("\x1b[<65;2;1M");
	expect(wheel).toBe(2);
	driver.handleInput("x");
	expect(keys).toContain("x");
});

test("clicks use the painted target from mouse-down, and dismissing selection does not activate it", () => {
	const tui = new TUI(process.stdout);
	const driver = tui as unknown as {
		frameCommitter: FrameCommitter;
		layoutRoot: { render(): string[] };
		paintedOverlayClickRects: Array<{
			rect: { x: number; y: number; width: number; height: number };
			onClick(): void;
		}>;
		handleInput(data: string): void;
		write(data: string): void;
	};
	driver.write = () => {};
	driver.layoutRoot = { render: () => initial };
	driver.frameCommitter.commit(initial, 21, 3, performance.now(), 1);
	let first = 0;
	let second = 0;
	const rect = { x: 0, y: 0, width: 20, height: 1 };
	driver.paintedOverlayClickRects = [
		{
			rect,
			onClick: () => {
				first++;
			},
		},
	];
	driver.handleInput("\x1b[<0;2;1M");
	driver.paintedOverlayClickRects = [
		{
			rect,
			onClick: () => {
				second++;
			},
		},
	];
	driver.handleInput("\x1b[<0;2;1m");
	expect(first).toBe(1);
	expect(second).toBe(0);
	driver.handleInput("\x1b[<0;2;1M\x1b[<32;5;1M\x1b[<0;5;1m");
	driver.handleInput("\x1b[<0;2;1M\x1b[<0;2;1m");
	expect(second).toBe(0);
	driver.handleInput("\x1b[<0;2;1M\x1b[<0;2;1m");
	expect(second).toBe(1);
});
