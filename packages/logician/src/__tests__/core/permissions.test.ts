import { test } from "bun:test";
import assert from "node:assert/strict";
import type { ToolCall } from "../../engine/index.ts";
import {
	PermissionPolicy,
	primaryArgString,
} from "../../engine/tools/permissions.ts";

function call(name: string, args: Record<string, unknown>): ToolCall {
	return { id: "t1", name, arguments: JSON.stringify(args) };
}

void test("deny rules win over allow rules and modes", () => {
	const pm = new PermissionPolicy({
		mode: "acceptAll",
		rules: { deny: ["bash(rm *)"], allow: ["bash"] },
	});
	const verdict = pm.evaluate(call("bash", { command: "rm -rf /tmp/x" }), {
		command: "rm -rf /tmp/x",
	});
	assert.equal(verdict.decision, "deny");
	assert.equal(verdict.source, "rule");
});

void test("allow rule matches glob against the command", () => {
	const pm = new PermissionPolicy({
		mode: "ask",
		rules: { allow: ["bash(git status*)"] },
	});
	assert.equal(
		pm.evaluate(call("bash", { command: "git status -sb" }), {
			command: "git status -sb",
		}).decision,
		"allow",
	);
	// Different command falls through to the ask mode.
	assert.equal(
		pm.evaluate(call("bash", { command: "git push" }), {
			command: "git push",
		}).decision,
		"ask",
	);
});

void test("plan mode allows read-only tools, denies the rest", () => {
	const pm = new PermissionPolicy({ mode: "plan" });
	assert.equal(
		pm.evaluate(call("read", { path: "a" }), { path: "a" }, {
			readOnly: true,
		} as never).decision,
		"allow",
	);
	const denied = pm.evaluate(call("write", { path: "a" }), { path: "a" });
	assert.equal(denied.decision, "deny");
	assert.match(denied.reason ?? "", /plan mode/i);
});

void test("acceptEdits allows edit tools, asks for bash", () => {
	const pm = new PermissionPolicy({ mode: "acceptEdits" });
	assert.equal(
		pm.evaluate(call("edit", { path: "a" }), { path: "a" }).decision,
		"allow",
	);
	assert.equal(
		pm.evaluate(call("bash", { command: "make" }), { command: "make" })
			.decision,
		"ask",
	);
});

void test("session allow persists after an 'always' decision", () => {
	const pm = new PermissionPolicy({ mode: "ask" });
	assert.equal(
		pm.evaluate(call("write", { path: "a" }), { path: "a" }).decision,
		"ask",
	);
	pm.addSessionAllow("write", { path: "a" });
	assert.equal(
		pm.evaluate(call("write", { path: "a" }), { path: "a" }).decision,
		"allow",
	);
	assert.equal(
		pm.evaluate(call("write", { path: "b" }), { path: "b" }).decision,
		"ask",
	);
});

void test("primaryArgString prefers command, then path, then JSON", () => {
	assert.equal(primaryArgString({ command: "ls", path: "x" }), "ls");
	assert.equal(primaryArgString({ path: "src/a.ts" }), "src/a.ts");
	assert.equal(primaryArgString({ n: 1 }), '{"n":1}');
});

void test("batch bash permissions deny if any command is denied", () => {
	const pm = new PermissionPolicy({
		mode: "acceptAll",
		rules: { deny: ["bash(rm *)"] },
	});
	const args = {
		commands: [{ command: "printf safe" }, { command: "rm file.txt" }],
	};
	assert.equal(pm.evaluate(call("bash", args), args).decision, "deny");
});

void test("batch bash permissions require every command to match allow rules", () => {
	const pm = new PermissionPolicy({
		mode: "ask",
		rules: { allow: ["bash(npm test*)"] },
	});
	const allowed = {
		commands: [{ command: "npm test" }, { command: "npm test -- --runInBand" }],
	};
	const mixed = {
		commands: [{ command: "npm test" }, { command: "npm publish" }],
	};
	assert.equal(pm.evaluate(call("bash", allowed), allowed).decision, "allow");
	assert.equal(pm.evaluate(call("bash", mixed), mixed).decision, "ask");
});

void test("interactive always approvals treat wildcard and regex characters literally", () => {
	for (const command of [
		"printf '*'",
		"echo file?.txt",
		"echo [a](b).+$^|\\",
		"echo first\nsecond",
		" echo padded ",
	]) {
		const pm = new PermissionPolicy({ mode: "ask" });
		pm.addSessionAllow("bash", { command });
		assert.equal(
			pm.evaluate(call("bash", { command }), { command }).decision,
			"allow",
		);
		for (const different of [
			command.replace("*", "anything").replace("?", "X"),
			command.trim(),
			`${command} extra`,
			`${command}\n`,
			`${command}\r\n`,
		]) {
			if (different === command) continue;
			assert.equal(
				pm.evaluate(call("bash", { command: different }), {
					command: different,
				}).decision,
				"ask",
				different,
			);
		}
	}
	const configured = new PermissionPolicy({
		mode: "ask",
		rules: { allow: ["bash(echo *)"] },
	});
	assert.equal(
		configured.evaluate(call("bash", { command: "echo any" }), {
			command: "echo any",
		}).decision,
		"allow",
	);
});

void test("batch interactive approvals cover literal members and retain deny precedence", () => {
	const pm = new PermissionPolicy({
		mode: "ask",
		rules: { deny: ["bash(rm *)"] },
	});
	const args = { commands: [{ command: "echo *" }, { command: "echo ?" }] };
	pm.addSessionAllow("bash", args);
	assert.equal(pm.evaluate(call("bash", args), args).decision, "allow");
	const different = {
		commands: [{ command: "echo *" }, { command: "echo other" }],
	};
	assert.equal(pm.evaluate(call("bash", different), different).decision, "ask");
	pm.addSessionAllow("bash", { command: "rm file" });
	assert.equal(
		pm.evaluate(call("bash", { command: "rm file" }), { command: "rm file" })
			.decision,
		"deny",
	);
});
