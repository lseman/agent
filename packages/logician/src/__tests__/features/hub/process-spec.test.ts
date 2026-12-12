import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createHubTool } from "../../../features/hub/hub-tool.ts";
import {
	HubProcessManager,
	type HubProcessSpec,
} from "../../../features/hub/process-manager.ts";

test("invalid launch specs fail before creating files or processes", async () => {
	const root = mkdtempSync("/tmp/logician-hub-spec-");
	const manager = new HubProcessManager({ stateDir: root });
	try {
		for (const patch of [
			{ name: "../escape" },
			{ name: "/absolute" },
			{ name: "." },
			{ name: "x".repeat(49) },
			{ application: "" },
			{ application: "bad\0name" },
			{ args: [42] },
			{ cwd: "bad\0path" },
			{ env: { KEY: 42 } },
			{ env: { "BAD=KEY": "value" } },
			{ pty: true },
			{ persist: true },
			{ restart: "always" },
			{ detached: "false" },
			{ ready: { log: "[" } },
			{ ready: { port: 0 } },
			{ ready: { port: 65536 } },
			{ ready: { timeout: Number.NaN } },
			{ ready: { timeout: 2147483648 } },
		]) {
			const spec = {
				name: "valid",
				application: process.execPath,
				...patch,
			} as unknown as HubProcessSpec;
			await expect(manager.start(spec)).rejects.toThrow();
			expect(manager.ps()).toEqual([]);
			expect(readdirSync(root)).toEqual([]);
		}
	} finally {
		manager.cleanupAll();
		rmSync(root, { recursive: true, force: true });
	}
});

test("invalid replacement preserves the existing process", async () => {
	const root = mkdtempSync("/tmp/logician-hub-preserve-spec-");
	const manager = new HubProcessManager({ stateDir: root });
	try {
		const first = await manager.start({
			name: "existing",
			application: process.execPath,
			args: ["-e", "setInterval(() => {}, 1000)"],
		});
		const tool = createHubTool({ manager });
		const result = await tool.execute(
			{
				op: "start",
				name: "existing",
				application: process.execPath,
				pty: true,
			},
			{ cwd: root },
		);
		expect(result).toMatchObject({ isError: true });
		expect(manager.describe("existing")).toMatchObject({
			pid: first.pid,
			status: "running",
		});
		await manager.stop("existing");
	} finally {
		manager.cleanupAll();
		rmSync(root, { recursive: true, force: true });
	}
});

test("tool reports failed startup as an error result", async () => {
	const root = mkdtempSync("/tmp/logician-hub-launch-failure-");
	const manager = new HubProcessManager({ stateDir: root });
	try {
		const result = await createHubTool({ manager }).execute(
			{
				op: "start",
				name: "missing",
				application: "/nonexistent-logician-process",
				ready: '{"log":"READY","timeout":1}',
			},
			{ cwd: root },
		);
		expect(result).toMatchObject({
			isError: true,
			content: 'Failed to start process "missing".',
		});
	} finally {
		manager.cleanupAll();
		rmSync(root, { recursive: true, force: true });
	}
});
