import { test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	buildBwrapCommand,
	createSandboxTool,
	getDefaultSandboxProfile,
	sandbox,
	setDefaultSandboxProfile,
} from "../../tools/sandbox.ts";

const bwrapAvailable =
	process.platform === "linux" &&
	spawnSync("bwrap", ["--version"], { stdio: "ignore" }).status === 0;

const bwrapTest = bwrapAvailable ? test : test.skip;

void bwrapTest(
	"bubblewrap keeps its synthetic home bind source alive until exit",
	async () => {
		const result = await sandbox.execute(
			{
				command: "test -d /home && printf sandbox-home-ok",
				profile: "code",
				timeout: 5,
			},
			{ cwd: process.cwd() },
		);

		assert.equal(typeof result, "object");
		if (typeof result === "object") {
			assert.equal(result.content, "sandbox-home-ok");
			assert.equal(result.details?.bwrapAvailable, true);
		}
	},
);

for (const profile of ["code", "full"] as const) {
	void bwrapTest(
		`${profile} profile cannot signal host processes or reach host runtime sockets`,
		async () => {
			const result = await createSandboxTool(() => profile).execute(
				{
					command: `kill -0 ${process.pid} 2>/dev/null && printf signal-reached-host; test -e /run/user && printf host-runtime-visible; test -e /run/dbus && printf host-bus-visible; printf done`,
					timeout: 5,
				},
				{ cwd: process.cwd() },
			);

			assert.equal(typeof result, "object");
			if (typeof result === "object") assert.equal(result.content, "done");
		},
	);
}

void test("model arguments cannot weaken the user-controlled sandbox profile", async () => {
	const previous = getDefaultSandboxProfile();
	setDefaultSandboxProfile("code");
	try {
		const result = await sandbox.execute(
			{ command: "printf should-not-run-unsandboxed", profile: "none" },
			{ cwd: process.cwd() },
		);
		assert.equal(typeof result, "object");
		if (typeof result === "object") {
			assert.equal(result.details?.profile, "code");
			if (!bwrapAvailable) assert.equal(result.isError, true);
		}
	} finally {
		setDefaultSandboxProfile(previous);
	}
});

void bwrapTest(
	"sandbox preserves temporary workspaces read-only and excludes inherited credentials",
	async () => {
		const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
		const { tmpdir } = await import("node:os");
		const path = await import("node:path");
		const { createSandboxTool } = await import("../../tools/sandbox.ts");
		const cwd = await mkdtemp(
			path.join(tmpdir(), "logician-sandbox-workspace-"),
		);
		const previous = process.env.LOGICIAN_SANDBOX_TEST_SECRET;
		process.env.LOGICIAN_SANDBOX_TEST_SECRET = "should-not-inherit";
		try {
			await writeFile(path.join(cwd, "fixture"), "workspace-visible");
			const result = await createSandboxTool(() => "code").execute(
				{
					command:
						'cat fixture; test -z "$LOGICIAN_SANDBOX_TEST_SECRET" && test -c /dev/null && ! touch blocked 2>/dev/null && printf " policy-ok"',
					timeout: 5,
				},
				{ cwd },
			);
			assert.equal(typeof result, "object");
			if (typeof result !== "string") {
				assert.equal(result.content, "workspace-visible policy-ok");
				assert.equal(result.isError, false);
			}
		} finally {
			if (previous === undefined)
				delete process.env.LOGICIAN_SANDBOX_TEST_SECRET;
			else process.env.LOGICIAN_SANDBOX_TEST_SECRET = previous;
			await rm(cwd, { recursive: true, force: true });
		}
	},
);

void test("host sandbox profile reports line truncation and flushes its complete capture", async () => {
	const { createSandboxTool } = await import("../../tools/sandbox.ts");
	const { readFile, rm } = await import("node:fs/promises");
	let capture: string | undefined;
	try {
		const result = await createSandboxTool(() => "none").execute(
			{
				command: 'for ((i=0; i<3000; i++)); do printf "line\\n"; done',
				timeout: 5,
			},
			{ cwd: process.cwd() },
		);
		assert.equal(typeof result, "object");
		if (typeof result === "string") return;
		assert.equal(result.isError, false);
		assert.equal(result.details?.profile, "none");
		const truncation = result.details?.truncation as {
			truncated: boolean;
			truncatedBy: string;
		};
		assert.equal(truncation.truncated, true);
		assert.equal(truncation.truncatedBy, "lines");
		const outputPath = result.details?.fullOutputPath;
		assert.ok(typeof outputPath === "string");
		capture = outputPath;
		assert.match(result.content, /Full output:/);
		assert.equal((await readFile(capture, "utf8")).length, 15000);
	} finally {
		if (capture) await rm(capture, { force: true });
	}
});

void bwrapTest(
	"isolated sandbox flushes byte-truncated captures before resolving",
	async () => {
		const { createSandboxTool } = await import("../../tools/sandbox.ts");
		const { readFile, rm } = await import("node:fs/promises");
		let capture: string | undefined;
		try {
			const result = await createSandboxTool(() => "code").execute(
				{ command: "head -c 100000 /dev/zero | tr '\\0' x", timeout: 5 },
				{ cwd: process.cwd() },
			);
			assert.equal(typeof result, "object");
			if (typeof result === "string") return;
			assert.equal(result.isError, false);
			const outputPath = result.details?.fullOutputPath;
			assert.ok(typeof outputPath === "string");
			capture = outputPath;
			assert.match(result.content, /Full output:/);
			assert.ok(result.content.length < 52000);
			assert.equal((await readFile(capture)).length, 100000);
		} finally {
			if (capture) await rm(capture, { force: true });
		}
	},
);

void test("sandbox host execution cancels a running process group", async () => {
	const { createSandboxTool } = await import("../../tools/sandbox.ts");
	const controller = new AbortController();
	const result = await createSandboxTool(() => "none").execute(
		{ command: "sleep 60 & printf ready; wait", timeout: 5 },
		{
			cwd: process.cwd(),
			signal: controller.signal,
			onUpdate: output => {
				if (output.includes("ready")) controller.abort();
			},
		},
	);
	assert.equal(typeof result, "object");
	if (typeof result === "string") return;
	assert.equal(result.isError, true);
	assert.equal(result.details?.status, "aborted");
	assert.match(result.content, /\[Command aborted\]/);
	assert.doesNotMatch(result.content, /Command terminated by signal/);
}, 3000);

void bwrapTest(
	"isolated sandbox timeout settles after terminating its command",
	async () => {
		const { createSandboxTool } = await import("../../tools/sandbox.ts");
		const result = await createSandboxTool(() => "code").execute(
			{ command: "sleep 60", timeout: 0.05 },
			{ cwd: process.cwd() },
		);
		assert.equal(typeof result, "object");
		if (typeof result === "string") return;
		assert.equal(result.isError, true);
		assert.equal(result.details?.status, "timed_out");
		assert.match(result.content, /\[Command timed out after 0\.05 seconds\]/);
		assert.doesNotMatch(result.content, /Command terminated by signal/);
	},
	3000,
);

void test("invalid dynamic sandbox profiles fail before launch and preserve the default", async () => {
	const before = getDefaultSandboxProfile();
	for (const profile of [
		undefined,
		null,
		false,
		"",
		"CODE",
		"missing",
		{},
		["none"],
	]) {
		assert.throws(
			() => setDefaultSandboxProfile(profile as never),
			/Invalid sandbox profile/,
		);
		assert.equal(getDefaultSandboxProfile(), before);
		assert.throws(
			() =>
				buildBwrapCommand(
					"echo must-not-run",
					profile as never,
					process.cwd(),
					"/tmp",
				),
			/Invalid sandbox profile/,
		);
		const invalid = createSandboxTool(() => profile as never);
		await assert.rejects(
			invalid.execute({ command: "echo must-not-run" }, { cwd: process.cwd() }),
			/Invalid sandbox profile/,
		);
	}
});
