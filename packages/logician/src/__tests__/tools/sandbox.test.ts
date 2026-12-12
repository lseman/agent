import { test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import {
	createSandboxTool,
	getDefaultSandboxProfile,
	sandbox,
	setDefaultSandboxProfile,
} from "../../tools/sandbox.ts";

void test("sandbox exposes nonzero exit status in model-visible output", async () => {
	const tool = createSandboxTool(() => "none");
	for (const command of ["exit 7", "printf diagnostic; exit 7"]) {
		const result = await tool.execute({ command }, {});
		assert.notEqual(typeof result, "string");
		if (typeof result === "string") return;
		assert.equal(result.isError, true);
		assert.match(result.content, /\[Command exited with code 7\]/);
		if (command.startsWith("printf"))
			assert.match(result.content, /diagnostic/);
		assert.equal((result.details as { exitCode: number }).exitCode, 7);
	}
});

void test("sandbox exposes signal termination in model-visible output", async () => {
	if (process.platform === "win32") return;
	const result = await createSandboxTool(() => "none").execute(
		{ command: "printf before-signal; kill -TERM $$" },
		{},
	);
	assert.notEqual(typeof result, "string");
	if (typeof result === "string") return;
	assert.equal(result.isError, true);
	assert.equal(result.details?.exitCode, null);
	assert.equal(result.details?.signal, "SIGTERM");
	assert.match(result.content, /before-signal/);
	assert.match(result.content, /\[Command terminated by signal SIGTERM\]/);
});

void test("detects bwrap on Linux when present on PATH", () => {
	if (process.platform !== "linux") return;
	const pathEnv = process.env.PATH ?? "";
	const bwrapDir = pathEnv
		.split(path.delimiter)
		.find(d => existsSync(path.join(d, "bwrap")));
	if (!bwrapDir) return;
	const fullPath = path.join(bwrapDir, "bwrap");
	const result = spawnSync(fullPath, ["--version"], {
		timeout: 5000,
		stdio: ["ignore", "pipe", "pipe"],
	});
	assert.equal(result.status, 0);
	assert.match(result.stdout.toString(), /bubblewrap/);
});

void test("sandbox tool has correct name", () => {
	assert.equal(sandbox.name, "sandbox");
});

void test("sandbox tool requires a command parameter", () => {
	const params = sandbox.parameters as Record<string, unknown>;
	const required = params.required as string[];
	assert.ok(required.includes("command"));
});

void test("sandbox profile is not model-controlled", () => {
	const props = sandbox.parameters.properties as Record<string, unknown>;
	assert.equal(props.profile, undefined);
});

void test("sandbox tool has a timeout parameter", () => {
	const props = sandbox.parameters.properties as Record<string, unknown>;
	assert.ok(props.timeout !== undefined);
});

void test("prepareArguments wraps a bare string as { command }", () => {
	const fn = sandbox.prepareArguments as
		| ((raw: unknown) => Record<string, unknown>)
		| undefined;
	assert.ok(fn);
	assert.deepEqual(fn?.("echo hello"), { command: "echo hello" });
});

void test("prepareArguments passes through an object with a command field", () => {
	const fn = sandbox.prepareArguments as
		| ((raw: unknown) => Record<string, unknown>)
		| undefined;
	assert.equal(fn?.({ command: "ls -la" }).command, "ls -la");
});

void test("prepareArguments accepts alternate keys (cmd) as command", () => {
	const fn = sandbox.prepareArguments as
		| ((raw: unknown) => Record<string, unknown>)
		| undefined;
	assert.equal(fn?.({ cmd: "pwd" }).command, "pwd");
});

void test("prepareArguments returns an empty object for null input", () => {
	const fn = sandbox.prepareArguments as
		| ((raw: unknown) => Record<string, unknown>)
		| undefined;
	assert.deepEqual(fn?.(null), {});
});

// ── Session default profile ─────────────────────────────────────────────

void test("default sandbox profile starts as code", () => {
	setDefaultSandboxProfile("code");
	assert.equal(getDefaultSandboxProfile(), "code");
});

void test("setDefaultSandboxProfile updates the module-level default", () => {
	const prev = getDefaultSandboxProfile();
	try {
		setDefaultSandboxProfile("full");
		assert.equal(getDefaultSandboxProfile(), "full");
		setDefaultSandboxProfile("none");
		assert.equal(getDefaultSandboxProfile(), "none");
	} finally {
		setDefaultSandboxProfile(prev);
	}
});

void test("sandbox timeout validation shares timer-safe schema and registry limits", async () => {
	const { createSandboxTool } = await import("../../tools/sandbox.ts");
	const tool = createSandboxTool(() => "none");
	const timeoutSchema = (
		tool.parameters.properties as Record<
			string,
			{ minimum: number; maximum: number }
		>
	).timeout;
	assert.equal(timeoutSchema.minimum, 0.001);
	assert.equal(tool.resolveTimeoutMs?.({}), 90_000);
	assert.equal(tool.resolveTimeoutMs?.({ timeout: 0.001 }), 30_001);
	assert.equal(
		tool.resolveTimeoutMs?.({ timeout: timeoutSchema.maximum }),
		2_147_483_647,
	);
	for (const timeout of [
		null,
		true,
		"1",
		0,
		-1,
		0.0001,
		Number.NaN,
		Infinity,
		timeoutSchema.maximum + 1,
	]) {
		const result = await tool.execute(
			{ command: "printf must-not-run", timeout },
			{},
		);
		assert.equal(typeof result, "object");
		if (typeof result !== "string") {
			assert.equal(result.isError, true);
			assert.match(result.content, /timeout must be a number/);
		}
		assert.equal(tool.resolveTimeoutMs?.({ timeout }), undefined);
	}
});
