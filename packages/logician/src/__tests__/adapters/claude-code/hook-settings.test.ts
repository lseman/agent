import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PluginRegistry } from "../../../adapters/claude-code/plugins/registry.ts";

const temporary: string[] = [];
afterEach(() => {
	for (const dir of temporary.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function fixture() {
	const home = mkdtempSync(path.join(tmpdir(), "logician-claude-settings-"));
	temporary.push(home);
	const cwd = path.join(home, "project with spaces");
	const user = path.join(home, ".claude", "settings.json");
	const project = path.join(cwd, ".claude", "settings.json");
	const local = path.join(cwd, ".claude", "settings.local.json");
	mkdirSync(path.dirname(user), { recursive: true });
	mkdirSync(path.dirname(project), { recursive: true });
	const registry = new PluginRegistry({
		env: {
			...process.env,
			HOME: home,
			CLAUDE_CONFIG_DIR: path.dirname(user),
			CLAUDE_CODE_PLUGIN_CACHE_DIR: path.join(home, "plugins"),
		},
	});
	return { cwd, user, project, local, registry };
}

const command = (output: unknown) => ({
	type: "command",
	command: `printf '%s\n' '${JSON.stringify(output)}'`,
});

test("user, project, and local Claude settings contribute hooks in source order", async () => {
	const { cwd, user, project, local, registry } = fixture();
	for (const [file, text] of [
		[user, "user"],
		[project, "project"],
		[local, "local"],
	] as const)
		writeFileSync(
			file,
			JSON.stringify({
				hooks: {
					UserPromptSubmit: [
						{
							matcher: "ignored-for-this-event",
							hooks: [command({ additionalContext: text })],
						},
					],
				},
			}),
		);
	const result = await registry.executeHookEvent("UserPromptSubmit", {
		cwd,
		prompt: "hello",
	});
	expect(result.additional_contexts).toEqual(["user", "project", "local"]);
	expect(result.errors).toEqual([]);
});

test("concurrent SessionStart commands compose context in source order", async () => {
	const { cwd, user, project, registry } = fixture();
	const slow = command({ additionalContext: "user startup" });
	slow.command = `sleep 0.02; ${slow.command}`;
	writeFileSync(
		user,
		JSON.stringify({
			hooks: { SessionStart: [{ matcher: "startup", hooks: [slow] }] },
		}),
	);
	writeFileSync(
		project,
		JSON.stringify({
			hooks: {
				SessionStart: [
					{
						matcher: "startup",
						hooks: [command({ additionalContext: "project startup" })],
					},
				],
			},
		}),
	);
	const result = await registry.executeSessionStartHooks("startup", { cwd });
	expect(result.additional_contexts).toEqual([
		"user startup",
		"project startup",
	]);
	expect(result.errors).toEqual([]);
});

test("settings hooks receive project cwd and CLAUDE_PROJECT_DIR", async () => {
	const { cwd, project, registry } = fixture();
	writeFileSync(
		path.join(cwd, "hook.sh"),
		'test "$PWD" = "$CLAUDE_PROJECT_DIR" || exit 2\ncat >/dev/null\necho \'{"additionalContext":"correct project"}\'\n',
	);
	writeFileSync(
		project,
		JSON.stringify({
			hooks: {
				UserPromptSubmit: [
					{
						hooks: [
							{ type: "command", command: 'sh "$CLAUDE_PROJECT_DIR/hook.sh"' },
						],
					},
				],
			},
		}),
	);
	const result = await registry.executeHookEvent("UserPromptSubmit", {
		cwd,
		prompt: "hello",
	});
	expect(result.additional_contexts).toContain("correct project");
	expect(result.decision).toBeUndefined();
});

test("a malformed source cannot suppress a later valid denial", async () => {
	const { cwd, user, project, registry } = fixture();
	writeFileSync(user, "{ broken");
	writeFileSync(
		project,
		JSON.stringify({
			hooks: {
				PreToolUse: [
					{
						matcher: "Bash",
						hooks: [
							command({
								hookSpecificOutput: {
									hookEventName: "PreToolUse",
									permissionDecision: "deny",
									permissionDecisionReason: "denied",
								},
							}),
						],
					},
				],
			},
		}),
	);
	const result = await registry.executeHookEvent("PreToolUse", {
		cwd,
		matcher_value: "Bash",
		tool_name: "Bash",
	});
	expect(result.permission_decision).toBe("deny");
	expect(result.errors).toHaveLength(1);
});

test("disableAllHooks follows settings precedence without changing native hooks", async () => {
	const { cwd, user, local, registry } = fixture();
	writeFileSync(
		user,
		JSON.stringify({
			disableAllHooks: true,
			hooks: {
				Stop: [
					{ hooks: [command({ decision: "block", reason: "still working" })] },
				],
			},
		}),
	);
	expect(
		(await registry.executeHookEvent("Stop", { cwd })).decision,
	).toBeUndefined();
	writeFileSync(local, JSON.stringify({ disableAllHooks: false }));
	expect((await registry.executeHookEvent("Stop", { cwd })).decision).toBe(
		"block",
	);
});
