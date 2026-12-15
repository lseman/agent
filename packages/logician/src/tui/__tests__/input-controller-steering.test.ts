import { test } from "bun:test";
import assert from "node:assert/strict";
import { isCtrlE } from "../application/controllers/input.ts";

void test("Ctrl+E recognizes bare CAN and CSI-u encodings", () => {
	assert.equal(isCtrlE("\x05"), true);
	assert.equal(isCtrlE("\x1b[5;5u"), true);
	assert.equal(isCtrlE("\x1b[27;5;5~"), true);
	assert.equal(isCtrlE("\r"), false);
	assert.equal(isCtrlE("\n"), false);
});

import { Transcript } from "../../transcript/transcript.ts";
import { setupInputHandler } from "../application/controllers/input.ts";
import { LogicianTUI } from "../application/tui.ts";
import { InputBar } from "../input/input-bar.ts";

function inputHarness() {
	let listener: (data: string) => unknown = () => {};
	const received: string[] = [];
	let cancelled = 0;
	const overlay = () => ({
		visible: false,
		isVisibleOverlay() {
			return this.visible;
		},
		handleInput: () => ({ type: "close" }),
		hide() {
			this.visible = false;
		},
	});
	const context = {
		tui: {
			addInputListener: (fn: typeof listener) => {
				listener = fn;
			},
			requestRender: () => {},
			removeOverlay: () => {},
		},
		inputBar: new InputBar(),
		urlCompletionSchemes: [],
		transcript: new Transcript(),
		transcriptDisplay: { setTurns: () => {} },
		bridge: {
			isActive: () => true,
			steerNow: (text: string) => received.push(text),
			steerQueue: (text: string) => received.push(text),
			flushSteeringNow: () => 0,
			respondToPermission: (id: string, decision: string) =>
				received.push(`${id}:${decision}`),
		},
		statusPanel: { update: () => {} },
		notify: () => {},
		hasActiveTurn: () => true,
		cancelActiveTurn: async () => {
			cancelled++;
		},
		turnState: { phase: "streaming" },
		requestExit: () => {},
		sessionTree: overlay(),
		pluginManager: overlay(),
		mcpManager: overlay(),
		queueManager: overlay(),
		modelSelector: overlay(),
		inferenceModeSelector: overlay(),
		themeSelector: overlay(),
		settingsSelector: overlay(),
		thinkingLevelSelector: overlay(),
		choicePopup: overlay(),
		permissionPopup: overlay(),
		fileMentionPopup: overlay(),
		skillPopup: overlay(),
		urlPopup: overlay(),
		slashPopup: overlay(),
		pendingPermission: null as null | { toolCallId: string; toolName: string },
		handleQueueManagerAction: () => {
			context.queueManager.hide();
		},
	};
	setupInputHandler(context as unknown as LogicianTUI);
	return {
		context,
		received,
		press: (key: string) => listener(key),
		cancelled: () => cancelled,
	};
}

test("Escape closes the queue manager before interrupting active work", () => {
	const h = inputHarness();
	h.context.queueManager.visible = true;
	h.press("\x1b");
	assert.equal(h.cancelled(), 0);
	assert.equal(h.context.queueManager.visible, false);
	h.press("\x1b");
	assert.equal(h.cancelled(), 0);
	h.press("\x1b");
	assert.equal(h.cancelled(), 1);
});

test("dismissing a permission prompt denies the pending request", () => {
	const h = inputHarness();
	h.context.permissionPopup.visible = true;
	h.context.pendingPermission = { toolCallId: "pending", toolName: "bash" };
	h.press("\x1b");
	assert.deepEqual(h.received, ["pending:deny"]);
	assert.equal(h.context.pendingPermission, null);
	assert.equal(h.cancelled(), 0);
});

test("Ctrl+C interrupts active work even when a selector is open", () => {
	const h = inputHarness();
	h.context.queueManager.visible = true;
	h.press("\x03");
	assert.equal(h.cancelled(), 1);
});

test("Ctrl+E submits a draft once and clears the composer", () => {
	const h = inputHarness();
	h.context.inputBar.valueText = "correction";
	h.press("\x05");
	assert.deepEqual(h.received, ["correction"]);
	assert.equal(h.context.inputBar.valueText, "");
});

test("clicking a queued message removes that queue entry before Send now", () => {
	const calls: string[] = [];
	const ctx = {
		bridge: {
			isActive: () => true,
			dropQueuedMessage: (index: number) => {
				calls.push(`drop:${index}`);
				return "selected";
			},
			steerNow: (text: string) => calls.push(`send:${text}`),
		},
		transcript: { getTurns: () => [] },
		transcriptDisplay: { setTurns: () => {} },
		tui: { requestRender: () => {} },
	};
	LogicianTUI.prototype.handleSteerQueueAction.call(
		ctx as unknown as LogicianTUI,
		{ type: "steerNow", message: "selected", index: 1 },
	);
	assert.deepEqual(calls, ["drop:1", "send:selected"]);
});

test("Escape clears a draft before a second press cancels active work", () => {
	const h = inputHarness();
	h.context.inputBar.valueText = "unsent draft";
	h.press("\x1b");
	assert.equal(h.context.inputBar.valueText, "");
	assert.equal(h.cancelled(), 0);
	h.press("\x1b");
	assert.equal(h.cancelled(), 1);
});
