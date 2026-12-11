import { describe, expect, test } from "bun:test";
import type { AgentConfig } from "@logician/log-core";
import type { RuntimeEvent } from "@logician/log-core/events";
import { AgentRuntime } from "../../application/agent-runtime.ts";
import {
	RuntimeConfiguration,
	type RuntimeSettingsSession,
	type RuntimeSettingsTools,
} from "../../application/configuration/runtime-configuration.ts";
import type { RuntimeSettingsPatch } from "../../application/types.ts";

class FakeSession implements RuntimeSettingsSession {
	patches: Partial<AgentConfig>[] = [];
	thinkingLevels: string[] = [];
	autoCompaction: boolean[] = [];
	models = {
		setThinkingLevel: (level: NonNullable<AgentConfig["thinkingLevel"]>) => {
			this.thinkingLevels.push(level);
		},
	};

	configure(patch: Partial<AgentConfig>): void {
		this.patches.push(patch);
	}

	enableAutoCompaction(enabled: boolean): void {
		this.autoCompaction.push(enabled);
	}
}

class FakeTools implements RuntimeSettingsTools {
	graphician: boolean[] = [];
	fffgrep: boolean[] = [];
	memoriam: boolean[] = [];
	setMemoriamEnabled(enabled: boolean): void {
		this.memoriam.push(enabled);
	}
	setGraphicianEnabled(enabled: boolean): void {
		this.graphician.push(enabled);
	}
	setFffgrepEnabled(enabled: boolean): void {
		this.fffgrep.push(enabled);
	}
}

class FakeMemoriam {
	enabled = true;
	closes = 0;
	isEnabled(): boolean {
		return this.enabled;
	}
	setEnabled(enabled: boolean): void {
		this.enabled = enabled;
		if (!enabled) this.closes++;
	}
}

function createRuntimeConfiguration(hasSession = true) {
	const config = {
		baseUrl: "http://localhost",
		model: "test",
		tools: [{ name: "base" }],
		cwd: "/tmp",
		maxIterations: 3,
	} as AgentConfig;
	const compaction = { enabled: true };
	const session = new FakeSession();
	const tools = new FakeTools();
	const memoriam = new FakeMemoriam();
	const backendLevels: string[] = [];
	const events: RuntimeEvent[] = [];
	let legroomCloses = 0;
	let legroomEnabled = true;
	const runtime = new RuntimeConfiguration({
		config,
		backend: {
			setDefaultThinkingLevel: level => backendLevels.push(level),
		},
		session: () => (hasSession ? session : null),
		sessionId: () => "session-1",
		tools,
		interactions: { mode: "acceptEdits" },
		legroom: {
			isEnabled: () => legroomEnabled,
			setEnabled: enabled => {
				legroomEnabled = enabled;
				if (!enabled) legroomCloses++;
			},
		},
		memoriam,
		defaultTools: () => config.tools,
		setReasoner: () => {},
		emit: event => events.push(event),
		postEditDiagnostics: true,
		compaction,
	});
	return {
		runtime,
		compaction,
		config,
		session,
		tools,
		memoriam,
		backendLevels,
		events,
		legroomCloses: () => legroomCloses,
	};
}

describe("RuntimeConfiguration", () => {
	test("applies Memoriam toggles to tool exposure and the live session", () => {
		const state = createRuntimeConfiguration();
		state.runtime.update({ memoriamEnabled: false });
		expect(state.memoriam.enabled).toBe(false);
		expect(state.tools.memoriam).toEqual([false]);
		expect(state.session.patches).toContainEqual({ tools: state.config.tools });
	});

	test("propagates model settings to config, session, and backend", () => {
		const state = createRuntimeConfiguration();
		state.runtime.update({ thinkingLevel: "high", temperature: 0.2 });
		expect(state.config.thinkingLevel).toBe("high");
		expect(state.config.temperature).toBe(0.2);
		expect(state.session.thinkingLevels).toEqual(["high"]);
		expect(state.backendLevels).toEqual(["high"]);
		expect(state.session.patches).toContainEqual({ temperature: 0.2 });
	});

	test("updates tool availability and reconfigures the live session", () => {
		const state = createRuntimeConfiguration();
		state.runtime.update({ graphicianEnabled: false, fffgrepEnabled: true });
		expect(state.tools.graphician).toEqual([false]);
		expect(state.tools.fffgrep).toEqual([true]);
		expect(state.session.patches.at(-1)?.tools).toEqual(state.config.tools);
	});

	test("owns feature lifecycle side effects and notices", () => {
		const state = createRuntimeConfiguration();
		state.runtime.update({ memoriamEnabled: false, legroomEnabled: false });
		expect(state.memoriam.enabled).toBe(false);
		expect(state.memoriam.closes).toBe(1);
		expect(state.legroomCloses()).toBe(1);
		expect(state.events).toHaveLength(2);
		expect(state.runtime.read().legroomEnabled).toBe(false);
	});
});

test("RTK setting changes affect bash calls in an already-created session", async () => {
	const { AgentSession } = await import("@logician/log-core/session");
	const { PermissionPolicy } = await import("@logician/log-core/permissions");
	const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const path = await import("node:path");
	const root = mkdtempSync(path.join(tmpdir(), "logician-rtk-settings-"));
	const originalPath = process.env.PATH;
	writeFileSync(
		path.join(root, "rtk"),
		'#!/bin/sh\nprintf "rtk %s\\n" "$2"\n',
		{ mode: 0o755 },
	);
	process.env.PATH = `${root}${path.delimiter}${originalPath ?? ""}`;
	const commands: unknown[] = [];
	let calls = 0;
	const backend: import("@logician/log-core").LLMBackend = {
		model: "settings-test",
		withModel: () => backend,
		remote: async () => ({ summary: "unused", preserveData: {} }),
		generate: async () => {
			calls++;
			return calls % 2 === 1
				? {
						content: "",
						stopReason: "stop",
						toolCalls: [
							{
								id: `call-${calls}`,
								name: "bash",
								arguments: JSON.stringify({ command: "git status" }),
							},
						],
					}
				: { content: "Done", stopReason: "stop", toolCalls: [] };
		},
	};
	const state = createRuntimeConfiguration();
	const session = new AgentSession({
		backend,
		cwd: root,
		maxIterations: 3,
		config: {
			...state.config,
			cwd: root,
			executionProfile: "minimal",
			runtimeHooksEnabled: false,
			rtkProxyEnabled: false,
			permissions: new PermissionPolicy({ mode: "acceptAll" }),
			tools: [
				{
					name: "bash",
					description: "Capture command",
					parameters: {
						type: "object",
						properties: { command: { type: "string" } },
					},
					execute: async args => {
						commands.push(args.command);
						return "ok";
					},
				},
			],
		},
	});
	state.session.configure = patch => session.configure(patch);
	try {
		await session.prompt("Check status before enabling proxying");
		state.runtime.update({ rtkProxyEnabled: true });
		await session.prompt("Check status with proxying");
		state.runtime.update({ rtkProxyEnabled: false });
		await session.prompt("Check status after disabling proxying");
		expect(commands).toEqual(["git status", "rtk git status", "git status"]);
		expect(state.runtime.read().rtkProxyEnabled).toBe(false);
	} finally {
		if (originalPath === undefined) delete process.env.PATH;
		else process.env.PATH = originalPath;
		rmSync(root, { recursive: true, force: true });
	}
});

test("compaction toggles update core policy and the replacement-session snapshot", () => {
	const state = createRuntimeConfiguration();
	state.runtime.update({ proactiveCompactionEnabled: false });
	expect(state.session.patches).toContainEqual({
		proactiveCompactionEnabled: false,
	});
	expect(state.session.autoCompaction).toEqual([false]);
	expect(state.compaction.enabled).toBe(false);
	state.runtime.update({ proactiveCompactionEnabled: true });
	expect(state.session.patches).toContainEqual({
		proactiveCompactionEnabled: true,
	});
	expect(state.compaction.enabled).toBe(true);
});

test("invalid mixed settings patches have no configuration or capability side effects", () => {
	for (const invalid of [
		{ maxIterations: 0 },
		{ inferenceMode: "missing" },
		{ reasonerId: "missing" },
		{ temperature: Number.NaN },
		{ guardsEnabled: "off" },
		{ unknownSetting: true },
		{ guardMode: "yes" },
		{ thinkingLevel: null },
		{ maxTokens: Infinity },
	]) {
		const state = createRuntimeConfiguration();
		const before = { ...state.config };
		const patch = {
			thinkingLevel: "high",
			temperature: 0.2,
			memoriamEnabled: false,
			...invalid,
		} as unknown as RuntimeSettingsPatch;
		expect(() => state.runtime.update(patch)).toThrow();
		expect(state.config).toEqual(before);
		expect(state.session.patches).toEqual([]);
		expect(state.session.thinkingLevels).toEqual([]);
		expect(state.backendLevels).toEqual([]);
		expect(state.memoriam.enabled).toBe(true);
		expect(state.events).toEqual([]);
		expect(state.tools.graphician).toEqual([]);
	}
});

test("runtime settings validation precedes all public update propagation", async () => {
	const runtime = new AgentRuntime({
		baseUrl: "http://127.0.0.1:1",
		model: "test",
		runtimeHooksEnabled: false,
		tools: [
			{
				name: "noop",
				description: "test",
				parameters: { type: "object", properties: {} },
				execute: async () => "ok",
			},
		],
	});
	try {
		const before = runtime.getSettingsData();
		expect(() =>
			runtime.updateSettings({ temperature: 0.2, maxIterations: 0 }),
		).toThrow();
		expect(runtime.getSettingsData()).toEqual(before);
		runtime.updateSettings({
			temperature: 0.2,
			maxIterations: 4,
			executionProfile: "autonomous",
		});
		expect(runtime.getSettingsData()).toEqual(
			expect.objectContaining({
				temperature: 0.2,
				maxIterations: 4,
				executionProfile: "autonomous",
			}),
		);
	} finally {
		await runtime.stop();
	}
});

test("steering interruption updates runtime state before and after session creation", () => {
	for (const hasSession of [false, true]) {
		const state = createRuntimeConfiguration(hasSession);
		for (const enabled of [true, false]) {
			state.runtime.update({ steeringInterrupt: enabled });
			expect(state.config.steeringInterrupt).toBe(enabled);
			if (hasSession) {
				expect(state.session.patches.at(-1)).toEqual({
					steeringInterrupt: enabled,
				});
			} else {
				expect(state.session.patches).toEqual([]);
			}
		}
	}
});

test("removed boolean guard update alias rejects before any settings mutation", () => {
	for (const patch of [
		{ guardMode: "on", guardsEnabled: false },
		{ guardMode: "off", guardsEnabled: true },
		{ guardMode: "auto", guardsEnabled: true },
		{ guardMode: "auto", guardsEnabled: false },
	] as const) {
		const state = createRuntimeConfiguration();
		const before = { ...state.config };
		expect(() => state.runtime.update({ temperature: 0.2, ...patch })).toThrow(
			"Unknown runtime setting",
		);
		expect(state.config).toEqual(before);
		expect(state.session.patches).toEqual([]);
	}
});

test("guard mode owns on, off, and reset-to-default updates", () => {
	const state = createRuntimeConfiguration();
	state.runtime.update({ guardMode: "on" });
	expect(state.config.guardsEnabled).toBe(true);
	state.runtime.update({ guardMode: "off" });
	expect(state.config.guardsEnabled).toBe(false);
	state.runtime.update({ guardMode: "auto" });
	expect(state.config.guardsEnabled).toBeUndefined();
});
