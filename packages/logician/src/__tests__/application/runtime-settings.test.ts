import { describe, expect, test } from "bun:test";
import {
	type RuntimeToggleKey,
	SettingsGateway,
} from "../../application/configuration/settings-gateway.ts";
import type { AgentConfig } from "../../engine/index.ts";

describe("SettingsGateway", () => {
	test("normalizes a client patch into core and feature mutations", () => {
		const config: AgentConfig = { baseUrl: "local", model: "model" };
		const toggles: Array<[RuntimeToggleKey, boolean]> = [];
		const settings = new SettingsGateway({
			config: () => config,
			patchCore: patch => Object.assign(config, patch),
			setThinkingLevel: level => {
				config.thinkingLevel = level;
			},
			setTemperature: value => {
				config.temperature = value;
			},
			setSteeringInterrupt: value => {
				config.steeringInterrupt = value;
			},
			setToggle: (key, enabled) => toggles.push([key, enabled]),
			permissionMode: () => "ask",
			postEditDiagnostics: () => true,
			legroomEnabled: () => true,
		});

		settings.update({
			maxIterations: 12,
			guardMode: "on",
			graphicianEnabled: false,
			legroomEnabled: false,
		});
		expect(config.maxIterations).toBe(12);
		expect(config.guardsEnabled).toBe(true);
		expect(toggles).toEqual([
			["graphicianEnabled", false],
			["legroomEnabled", false],
		]);
		expect(settings.read().permissionMode).toBe("ask");
		expect(settings.read().legroomEnabled).toBe(true);
	});
});
