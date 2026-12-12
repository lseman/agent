import { describe, expect, test } from "bun:test";
import { executeProcessCommand } from "../../application/commands/process-command.ts";

describe("executeProcessCommand", () => {
	test("captures combined command output and exit status", async () => {
		const result = await executeProcessCommand(
			process.cwd(),
			"printf command-ok",
		);
		expect(result).toEqual({ output: "command-ok", exitCode: 0 });
	});
});

test("direct commands abort their running shell group", async () => {
	const controller = new AbortController();
	const result = await executeProcessCommand(
		process.cwd(),
		"sleep 60 & printf ready; wait",
		{
			signal: controller.signal,
			onUpdate: output => {
				if (output.includes("ready")) controller.abort();
			},
		},
	);
	expect(result.exitCode).toBe(130);
	expect(result.output).toContain("Command aborted");
}, 3000);

test("pre-aborted direct commands skip execution even with an invalid cwd", async () => {
	const result = await executeProcessCommand(
		"/nonexistent-logician-pre-abort",
		"touch never",
		{ signal: AbortSignal.abort() },
	);
	expect(result).toEqual({ output: "Command aborted", exitCode: 130 });
});

test("direct command output is bounded and points to a complete capture", async () => {
	const { readFileSync, rmSync } = await import("node:fs");
	let artifact: string | undefined;
	try {
		const result = await executeProcessCommand(
			process.cwd(),
			'for ((i=0; i<6000; i++)); do printf "line-%04d\\n" "$i"; done',
		);
		expect(result.exitCode).toBe(0);
		expect(result.output.length).toBeLessThan(52000);
		artifact = result.output.match(/Full output: ([^\n\]]+)/)?.[1];
		expect(artifact).toBeDefined();
		if (!artifact) throw new Error("Missing full command output artifact");
		const complete = readFileSync(artifact, "utf8");
		expect(complete.startsWith("line-0000\n")).toBe(true);
		expect(complete.endsWith("line-5999\n")).toBe(true);
		expect(complete.length).toBe(60000);
	} finally {
		if (artifact) rmSync(artifact);
	}
});

test("runtime shutdown cancels an active direct command and closes admission", async () => {
	const { AgentRuntime } = await import("../../application/agent-runtime.ts");
	const { existsSync, mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const cwd = mkdtempSync(join(tmpdir(), "logician-direct-runtime-"));
	const runtime = new AgentRuntime({
		cwd,
		baseUrl: "http://127.0.0.1:1",
		model: "test",
		runtimeHooksEnabled: false,
		autoStartMcp: false,
	});
	try {
		const work = runtime.executeBashCommand("printf ready > ready; sleep 60");
		expect(runtime.isActive()).toBe(true);
		const deadline = Date.now() + 2000;
		while (!existsSync(join(cwd, "ready")) && Date.now() < deadline)
			await Bun.sleep(5);
		expect(existsSync(join(cwd, "ready"))).toBe(true);
		await runtime.stop();
		expect((await work).exitCode).toBe(130);
		expect(runtime.isActive()).toBe(false);
		await expect(runtime.executeBashCommand("printf rejected")).rejects.toThrow(
			"stopped accepting",
		);
	} finally {
		await runtime.stop();
		rmSync(cwd, { recursive: true, force: true });
	}
}, 10000);

test("stopping one runtime leaves another runtime's shell running", async () => {
	const { AgentRuntime } = await import("../../application/agent-runtime.ts");
	const { existsSync, mkdtempSync, rmSync, writeFileSync } = await import(
		"node:fs"
	);
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const cwd = mkdtempSync(join(tmpdir(), "logician-runtime-process-owners-"));
	const options = {
		cwd,
		baseUrl: "http://127.0.0.1:1",
		model: "test",
		runtimeHooksEnabled: false,
		autoStartMcp: false,
	};
	const first = new AgentRuntime(options);
	const second = new AgentRuntime(options);
	const work = second.executeBashCommand(
		"printf ready > ready; while [ ! -f release ]; do sleep 0.02; done; printf survived",
	);
	try {
		const deadline = Date.now() + 2000;
		while (!existsSync(join(cwd, "ready")) && Date.now() < deadline)
			await Bun.sleep(5);
		expect(existsSync(join(cwd, "ready"))).toBe(true);
		await first.stop();
		writeFileSync(join(cwd, "release"), "continue");
		expect(await work).toEqual({ output: "survived", exitCode: 0 });
	} finally {
		await Promise.allSettled([first.stop(), second.stop(), work]);
		rmSync(cwd, { recursive: true, force: true });
	}
}, 10000);
