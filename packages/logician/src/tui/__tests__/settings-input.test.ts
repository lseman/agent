import { spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import * as configuration from "../../configuration/index.ts";
import { createLocalHandlers } from "../application/commands/local-handlers.ts";
import { handleSettingsSelectorAction } from "../application/controllers/overlays/settings.ts";
import { parseSettingsNumber } from "../application/settings-input.ts";

test("numeric settings consume complete input and enforce safe integer limits", () => {
	for (const input of [
		"",
		" ",
		"12oops",
		"1.5",
		"1e3",
		"0x10",
		"Infinity",
		"NaN",
		"9007199254740993",
		"0",
		"-1",
	]) {
		assert.equal(
			parseSettingsNumber(input, { integer: true, min: 1 }),
			undefined,
			input,
		);
	}
	assert.equal(parseSettingsNumber(" 0012 ", { integer: true, min: 1 }), 12);
	assert.equal(
		parseSettingsNumber("9007199254740991", { integer: true, min: 1 }),
		Number.MAX_SAFE_INTEGER,
	);
	for (const input of ["", " ", "0x1", "0.2junk", "Infinity", "2.01", "-0.1"]) {
		assert.equal(
			parseSettingsNumber(input, { min: 0, max: 2 }),
			undefined,
			input,
		);
	}
	for (const input of ["0", "2", ".25", "2.5e-1"]) {
		assert.equal(parseSettingsNumber(input, { min: 0, max: 2 }), Number(input));
	}
});

test("command and overlay reject malformed numeric input without applying or saving", () => {
	const updates: unknown[] = [];
	const errors: string[] = [];
	const ctx = {
		bridge: { updateSettings: (patch: unknown) => updates.push(patch) },
		statusPanel: { update: () => {} },
		settingsSelector: { setMessage: () => {} },
		tui: {
			requestRender: () => {},
			removeOverlay: () => {},
			setShowHardwareCursor: () => {},
		},
		transcript: { getTurns: () => [] },
		transcriptDisplay: { setTurns: () => {} },
		notify: (message: string, level: string) => {
			if (level === "error") errors.push(message);
		},
	};
	const handlers = createLocalHandlers(ctx as never);
	const save = spyOn(configuration, "saveConfigField").mockReturnValue(true);
	try {
		for (const [key, label, inputs] of [
			["temp", "Temperature", ["", "0x1", "0.2junk"]],
			[
				"max-tokens",
				"Max tokens",
				["12oops", "1.5", "1e3", "9007199254740993"],
			],
			[
				"max-iterations",
				"Max iterations",
				["12oops", "1.5", "1e3", "9007199254740993"],
			],
		] as const) {
			for (const value of inputs) {
				assert.match(String(handlers.settings(`${key} ${value}`)), /must be/);
				handleSettingsSelectorAction(ctx as never, {
					type: "change",
					settingName: label,
					value,
				});
			}
		}
		assert.equal(errors.length, 11);
		assert.deepEqual(updates, []);
		assert.equal(save.mock.calls.length, 0);
		handlers.settings("max-tokens 12000");
		handleSettingsSelectorAction(ctx as never, {
			type: "change",
			settingName: "Temperature",
			value: ".25",
		});
		assert.deepEqual(updates, [{ maxTokens: 12000 }, { temperature: 0.25 }]);
		assert.deepEqual(save.mock.calls, [
			["maxTokens", 12000],
			["temperature", 0.25],
		]);
	} finally {
		save.mockRestore();
	}
});
