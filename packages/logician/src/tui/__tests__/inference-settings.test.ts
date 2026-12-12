import { test } from "bun:test";
import assert from "node:assert/strict";
import {
	applyThinkingLevel,
	cycleInferenceMode,
	INFERENCE_MODE_ORDER,
	type InferenceMode,
	setInferenceMode,
} from "../application/inference-settings.ts";

function createContext() {
	const applied: string[] = [];
	const savedNotifications: string[] = [];
	const ctx = {
		bridge: {
			updateSettings: (patch: { inferenceMode?: string }) => {
				if (patch.inferenceMode) applied.push(patch.inferenceMode);
			},
		},
		statusPanel: { update: () => {} },
		tui: { requestRender: () => {} },
		inferenceMode: "instruct-general" as InferenceMode,
		thinkingLevel: "off",
		notify: (message: string) => savedNotifications.push(message),
	};
	return { ctx, applied, savedNotifications };
}

void test("all inference presets can be selected", () => {
	const { ctx, applied } = createContext();
	for (const mode of INFERENCE_MODE_ORDER) setInferenceMode(ctx as never, mode);
	assert.deepEqual(applied, INFERENCE_MODE_ORDER);
});

void test("inference mode cycling reaches every preset and wraps", () => {
	const { ctx } = createContext();
	ctx.inferenceMode = "thinking-general";
	const visited: string[] = [];
	for (let i = 0; i < INFERENCE_MODE_ORDER.length; i++) {
		cycleInferenceMode(ctx as never);
		visited.push(ctx.inferenceMode);
	}
	const start = INFERENCE_MODE_ORDER.indexOf("thinking-general");
	assert.deepEqual(visited, [
		...INFERENCE_MODE_ORDER.slice(start + 1),
		...INFERENCE_MODE_ORDER.slice(0, start + 1),
	]);
});

void test("rejected inference and thinking settings preserve local state and display", () => {
	const { ctx, savedNotifications } = createContext();
	let displayUpdates = 0;
	ctx.statusPanel.update = () => {
		displayUpdates++;
	};
	const failure = new Error("runtime rejected update");
	ctx.bridge.updateSettings = () => {
		throw failure;
	};
	assert.throws(
		() => setInferenceMode(ctx as never, "auto"),
		error => error === failure,
	);
	assert.equal(ctx.inferenceMode, "instruct-general");
	assert.throws(
		() => applyThinkingLevel(ctx as never, "high"),
		error => error === failure,
	);
	assert.equal(ctx.thinkingLevel, "off");
	assert.equal(displayUpdates, 0);
	assert.deepEqual(savedNotifications, []);
});
