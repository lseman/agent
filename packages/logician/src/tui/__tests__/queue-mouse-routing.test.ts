import { test } from "bun:test";
import assert from "node:assert/strict";
import { Flex } from "../rendering/flex.ts";
import { type LayoutFrame, renderLayoutFrame } from "../rendering/layout.ts";
import { ScrollView } from "../rendering/scroll-view.ts";
import { SteerQueue } from "../status/steer-queue.ts";
import { TUI } from "../terminal/core.ts";
import type { FrameCommitter } from "../terminal/frame-committer.ts";
import { initTheme } from "../terminal/theme.ts";

test("real mouse input reaches the steering queue outside the primary transcript scroll view", () => {
	initTheme("dark");
	const actions: unknown[] = [];
	const queue = new SteerQueue();
	queue.setItems(["clicked correction"]);
	queue.setCallbacks({ onAction: action => actions.push(action) });
	let transcriptClicks = 0;
	const transcript = {
		render: () => ["transcript"],
		handleMouse: () => {
			transcriptClicks++;
			return true;
		},
	};
	const scroll = new ScrollView(transcript, { primary: true });
	const dock = new Flex();
	dock.addChild(queue);
	dock.addChild({ render: () => ["› prompt"] });
	const root = new Flex([
		{ component: scroll, basis: 0, grow: 1, minSize: 1 },
		{ component: dock, basis: "auto", grow: 0 },
	]);
	const frame = renderLayoutFrame(root, 80, 20, () => {});
	const tui = new TUI(process.stdout);
	const driver = tui as unknown as {
		layoutRoot: typeof root;
		currentLayoutFrame: LayoutFrame;
		frameCommitter: FrameCommitter;
		handleInput: (s: string) => void;
		requestRender: () => void;
		write: () => void;
	};
	driver.layoutRoot = root;
	driver.currentLayoutFrame = frame;
	driver.requestRender = () => {};
	driver.write = () => {};
	driver.frameCommitter.commit(frame.lines, 80, 20, performance.now(), 1);
	const y = frame.lines.findIndex(line =>
		Bun.stripANSI(line).includes("clicked correction"),
	);
	assert.ok(y >= 0);
	driver.handleInput(`\x1b[<0;5;${y + 1}M\x1b[<0;5;${y + 1}m`);
	assert.deepEqual(actions, [
		{ type: "steerNow", message: "clicked correction", index: 0 },
	]);
	assert.equal(transcriptClicks, 0);
	driver.handleInput("\x1b[<0;5;1M\x1b[<0;5;1m");
	assert.equal(transcriptClicks, 1);
});
