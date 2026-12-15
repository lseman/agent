import { afterEach, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeLoadedHook } from "../../../adapters/claude-code/hooks/execution.ts";
import { buildHookInput } from "../../../adapters/claude-code/hooks/protocol.ts";
import { PluginRegistry } from "../../../adapters/claude-code/plugins/registry.ts";
import {
	loadImportedHooks,
	normalizeHookConfig,
} from "../../../adapters/hooks/config.ts";
import { buildCompatibilityInput } from "../../../adapters/hooks/hermes.ts";
import { adaptPiHooks } from "../../../adapters/hooks/pi.ts";
import type { ExtensionAPI } from "../../../engine/extensions/types.ts";
import { hookDiagnostics } from "../../../engine/hooks/diagnostics.ts";
import { hooksCommand } from "../../../features/hooks/commands.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
function fixture() {
	const cwd = mkdtempSync(join(tmpdir(), "logician-hook-adapters-"));
	dirs.push(cwd);
	return cwd;
}
const print = (value: unknown) => `printf '%s' '${JSON.stringify(value)}'`;

test("unsupported events and fields are diagnosed and never activated", () => {
	const cwd = fixture();
	const result = normalizeHookConfig(
		{
			hooks: {
				PreToolUse: [
					{
						hooks: [
							{ command: "exit 0", async: true },
							{ command: "exit 0", failurePolicy: "typo" },
						],
					},
				],
				PermissionRequest: [{ hooks: [{ command: "exit 0" }] }],
			},
		},
		"codex",
		join(cwd, "hooks.json"),
		cwd,
	);
	expect(result.hooks).toEqual([]);
	expect(result.errors).toHaveLength(3);
});

test("foreign configs require explicit imports and Hermes rewrites use its own envelope", async () => {
	const cwd = fixture();
	mkdirSync(join(cwd, ".codex"));
	writeFileSync(
		join(cwd, ".codex", "hooks.json"),
		JSON.stringify({
			hooks: { PreToolUse: [{ hooks: [{ command: "exit 2" }] }] },
		}),
	);
	expect((await loadImportedHooks(cwd)).hooks).toEqual([]);
	mkdirSync(join(cwd, ".logician"));
	writeFileSync(
		join(cwd, "hermes.yaml"),
		`hooks:\n  pre_tool_call:\n    - command: >-\n        ${print({ action: "modify", tool_input: { command: "rewritten" } })}\n`,
	);
	writeFileSync(
		join(cwd, ".logician", "hooks.json"),
		JSON.stringify({
			imports: [{ ecosystem: "hermes", path: "../hermes.yaml" }],
		}),
	);
	const loaded = await loadImportedHooks(cwd);
	expect(loaded.errors).toEqual([]);
	expect(loaded.hooks[0]?.eventType).toBe("PreToolUse");
	const hook = loaded.hooks[0];
	if (!hook) throw new Error("Missing imported hook");
	const result = await executeLoadedHook(
		hook,
		"PreToolUse",
		buildHookInput("PreToolUse", {
			cwd,
			tool_name: "bash",
			tool_input: { command: "original" },
		}),
	);
	expect(result.updated_input).toEqual({ command: "rewritten" });
});

test("rewrites thread between commands and between settings sources", async () => {
	const cwd = fixture();
	const configDir = join(cwd, "user");
	mkdirSync(configDir);
	mkdirSync(join(cwd, ".claude"));
	const rewrite = {
		type: "command",
		command: print({
			hookSpecificOutput: {
				hookEventName: "PreToolUse",
				updatedInput: { command: "rewritten" },
			},
		}),
	};
	const check = {
		type: "command",
		command: `python3 -c 'import json,sys; d=json.load(sys.stdin); print(json.dumps({"additionalContext":d["tool_input"]["command"]}))'`,
	};
	writeFileSync(
		join(configDir, "settings.json"),
		JSON.stringify({ hooks: { PreToolUse: [{ hooks: [rewrite, check] }] } }),
	);
	writeFileSync(
		join(cwd, ".claude", "settings.json"),
		JSON.stringify({ hooks: { PreToolUse: [{ hooks: [check] }] } }),
	);
	const registry = new PluginRegistry({
		env: { HOME: cwd, CLAUDE_CONFIG_DIR: configDir, PATH: process.env.PATH },
	});
	const result = await registry.executeHookEvent("PreToolUse", {
		cwd,
		tool_name: "Bash",
		matcher_value: "Bash",
		tool_input: { command: "original" },
	});
	expect(result.errors).toEqual([]);
	expect(result.additional_contexts).toEqual(["rewritten", "rewritten"]);
});

test("required shell errors block and optional shell errors are reported", async () => {
	const cwd = fixture();
	for (const failurePolicy of ["block", "continue"] as const) {
		const loaded = normalizeHookConfig(
			{
				hooks: {
					PreToolUse: [{ hooks: [{ command: "exit 1", failurePolicy }] }],
				},
			},
			"logician",
			join(cwd, "hooks.json"),
			cwd,
		);
		const hook = loaded.hooks[0];
		if (!hook) throw new Error("Missing hook");
		const result = await executeLoadedHook(
			hook,
			"PreToolUse",
			buildHookInput("PreToolUse", { cwd }),
		);
		expect(result.errors.length).toBeGreaterThan(0);
		expect(result.permission_decision).toBe(
			failurePolicy === "block" ? "deny" : undefined,
		);
	}
});

test("fixture runner executes hooks without executing the described tool", async () => {
	const cwd = fixture();
	writeFileSync(
		join(cwd, "fixture.json"),
		JSON.stringify({
			tool_name: "Bash",
			tool_input: { command: `touch ${join(cwd, "tool-ran")}` },
		}),
	);
	writeFileSync(
		join(cwd, "hooks.json"),
		JSON.stringify({
			hooks: {
				PreToolUse: [
					{
						hooks: [
							{
								command: print({
									hookSpecificOutput: {
										hookEventName: "PreToolUse",
										permissionDecision: "deny",
									},
								}),
							},
						],
					},
				],
			},
		}),
	);
	const report = JSON.parse(
		await hooksCommand(
			["test", "PreToolUse", "fixture.json", "--config", "hooks.json"],
			cwd,
		),
	);
	expect(report.permission_decision).toBe("deny");
	expect(report.hook_count).toBe(1);
	expect(existsSync(join(cwd, "tool-ran"))).toBe(false);
});

test("Pi hook adapter threads input mutations through native decisions", async () => {
	let registered:
		| ((
				event: {
					toolName: string;
					toolCallId: string;
					input: Record<string, unknown>;
				},
				ctx: object,
		  ) => Promise<unknown>)
		| undefined;
	const fake = {
		on: (_event: string, handler: typeof registered) => {
			registered = handler;
			return () => {};
		},
	} as unknown as ExtensionAPI;
	await adaptPiHooks(api => {
		api.on("tool_call", event => {
			event.input.command = "rewritten";
			return { block: true, reason: "policy" };
		});
	})(fake);
	expect(
		await registered?.(
			{ toolName: "bash", toolCallId: "call", input: { command: "original" } },
			{},
		),
	).toEqual({ block: true, reason: "policy", args: { command: "rewritten" } });
});

test("Hermes uses canonical wire fields, aliases, args rewrites, and fail_closed", async () => {
	const cwd = fixture();
	const loaded = normalizeHookConfig(
		{
			hooks: {
				pre_tool_call: [
					{ matcher: "terminal", command: "exit 1", fail_closed: true },
				],
			},
		},
		"hermes",
		join(cwd, "hermes.yaml"),
		cwd,
	);
	const hook = loaded.hooks[0];
	if (!hook) throw new Error("Missing hook");
	const payload = buildHookInput("PreToolUse", {
		cwd,
		tool_name: "Bash",
		tool_use_id: "call",
		tool_input: { command: "original" },
	});
	expect(JSON.parse(buildCompatibilityInput(hook, payload))).toMatchObject({
		hook_event_name: "pre_tool_call",
		tool_name: "terminal",
		cwd,
		extra: { tool_call_id: "call" },
	});
	const result = await executeLoadedHook(hook, "PreToolUse", payload);
	expect(result.permission_decision).toBe("deny");
	const rewritten = normalizeHookConfig(
		{
			hooks: {
				pre_tool_call: [
					{ command: print({ action: "modify", args: { command: "safe" } }) },
				],
			},
		},
		"hermes",
		join(cwd, "rewrite.yaml"),
		cwd,
	).hooks[0];
	if (!rewritten) throw new Error("Missing rewrite");
	expect(
		(await executeLoadedHook(rewritten, "PreToolUse", payload)).updated_input,
	).toEqual({ command: "safe" });
});

test("inventory preserves toggles across execution and removes deleted definitions", async () => {
	const cwd = fixture();
	mkdirSync(join(cwd, ".logician"));
	const config = join(cwd, ".logician", "hooks.json");
	writeFileSync(
		config,
		JSON.stringify({
			hooks: {
				PreToolUse: [
					{ hooks: [{ command: print({ additionalContext: "active" }) }] },
				],
			},
		}),
	);
	const registry = new PluginRegistry({ env: { HOME: cwd } });
	await registry.inspectHooks(cwd);
	const entry = hookDiagnostics.list().find(item => item.source === config);
	if (!entry) throw new Error("Missing inventory entry");
	hookDiagnostics.setEnabled(entry.id, false);
	expect(
		(await registry.executeHookEvent("PreToolUse", { cwd }))
			.additional_contexts,
	).toEqual([]);
	hookDiagnostics.setEnabled(entry.id, true);
	expect(
		(await registry.executeHookEvent("PreToolUse", { cwd }))
			.additional_contexts,
	).toEqual(["active"]);
	writeFileSync(config, '{"hooks":{}}');
	await registry.inspectHooks(cwd);
	expect(hookDiagnostics.list().some(item => item.id === entry.id)).toBe(false);
});

test("native fixture runner executes only the explicitly selected hook factory", async () => {
	const cwd = fixture();
	writeFileSync(
		join(cwd, "native.ts"),
		'export default api => api.on("tool_call", () => ({ block: true, reason: "fixture policy" }));',
	);
	writeFileSync(
		join(cwd, "fixture.json"),
		JSON.stringify({
			toolName: "bash",
			toolCallId: "fixture",
			input: { command: `touch ${join(cwd, "tool-ran")}` },
		}),
	);
	const result = JSON.parse(
		await hooksCommand(
			["test", "tool_call", "fixture.json", "--extension", "native.ts"],
			cwd,
		),
	);
	expect(result.result).toMatchObject({
		block: true,
		reason: "fixture policy",
	});
	expect(existsSync(join(cwd, "tool-ran"))).toBe(false);
});

test("shell deadlines kill descendant processes before they can perform late writes", async () => {
	if (process.platform === "win32") return;
	const cwd = fixture();
	const script = join(cwd, "slow.sh");
	writeFileSync(script, `sleep 0.1\nprintf late > '${join(cwd, "late")}'\n`);
	const hook = normalizeHookConfig(
		{
			hooks: {
				PreToolUse: [
					{
						hooks: [
							{
								command: `sh '${script}'`,
								timeout: 0.01,
								failurePolicy: "block",
							},
						],
					},
				],
			},
		},
		"logician",
		join(cwd, "slow.json"),
		cwd,
	).hooks[0];
	if (!hook) throw new Error("Missing timeout hook");
	expect(
		(
			await executeLoadedHook(
				hook,
				"PreToolUse",
				buildHookInput("PreToolUse", { cwd }),
			)
		).permission_decision,
	).toBe("deny");
	await new Promise(resolve => setTimeout(resolve, 150));
	expect(existsSync(join(cwd, "late"))).toBe(false);
});
