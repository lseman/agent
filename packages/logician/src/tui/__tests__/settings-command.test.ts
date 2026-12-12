import { spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import * as configuration from "../../configuration/index.ts";
import { handleSettingsCommand } from "../application/commands/settings-command.ts";

test("settings commands validate complete values before updating or persisting", () => {
	const effects: unknown[] = [];
	const ctx = {
		bridge: {
			updateSettings: (patch: unknown) => effects.push(patch),
			setPermissionMode: (mode: string) => effects.push(mode),
		},
	} as unknown as Parameters<typeof handleSettingsCommand>[0];
	const save = spyOn(configuration, "saveConfigField").mockReturnValue(true);
	const nested = spyOn(configuration, "saveConfigNestedField").mockReturnValue(
		true,
	);
	try {
		for (const input of [
			"compaction",
			"compaction typo",
			"compaction on extra",
			"diagnostics yes",
			"post-edit-diagnostics",
			"permissions typo",
			"permissions ask extra",
			"guards auto extra",
		]) {
			assert.match(handleSettingsCommand(ctx, input), /Usage:/, input);
		}
		assert.match(handleSettingsCommand(ctx, "max-tokens 12 extra"), /must be/);
		assert.match(handleSettingsCommand(ctx, "temp 0.2 extra"), /must be/);
		assert.deepEqual(effects, []);
		assert.equal(save.mock.calls.length, 0);
		assert.equal(nested.mock.calls.length, 0);
		for (const mode of configuration.getEnumValues("permissionMode") ?? []) {
			handleSettingsCommand(ctx, `permissions ${mode}`);
			assert.equal(effects.at(-1), mode);
			assert.deepEqual(save.mock.calls.at(-1), ["permissionMode", mode]);
		}
		handleSettingsCommand(ctx, "compaction ON");
		assert.deepEqual(effects.at(-1), { proactiveCompactionEnabled: true });
		assert.deepEqual(nested.mock.calls.at(-1), ["compaction", "enabled", true]);
		handleSettingsCommand(ctx, "diagnostics OFF");
		assert.deepEqual(effects.at(-1), { postEditDiagnostics: false });
	} finally {
		save.mockRestore();
		nested.mockRestore();
	}
});

test("inference and Auto commands normalize accepted values before applying", () => {
	const modes: string[] = [];
	const profiles: string[] = [];
	const ctx = {
		setInferenceMode: (mode: string) => modes.push(mode),
		setExecutionProfile: (profile: string) => profiles.push(profile),
	} as unknown as Parameters<typeof handleSettingsCommand>[0];
	for (const mode of configuration.getEnumValues("inferenceMode") ?? []) {
		assert.equal(
			handleSettingsCommand(ctx, `inference-mode ${mode.toUpperCase()}`),
			`Inference mode: ${mode}`,
		);
		assert.equal(modes.at(-1), mode);
	}
	assert.equal(
		handleSettingsCommand(ctx, "execution-policy AUTO"),
		"Execution mode: auto",
	);
	assert.deepEqual(profiles, ["autonomous"]);
});
