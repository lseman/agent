import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ExtensionRuntimeDeps,
	resolveRuntimeTools,
} from "../../agent/integrations/extensions.ts";
import type { AgentConfig } from "../../contracts/config.ts";
import { ExtensionRunner } from "../../extensions/runner.ts";

test("native commands use invocation context without changing their startup defaults", async () => {
	const directory = mkdtempSync(join(tmpdir(), "logician-command-context-"));
	const runner = new ExtensionRunner({ sessionId: "startup", cwd: "/startup" });
	try {
		const entry = join(directory, "extension.ts");
		writeFileSync(
			entry,
			`export default api => { api.registerCommand({ name: "where", description: "Report context", handler: (_args, ctx) => ctx.sessionId + "|" + ctx.cwd }); };`,
		);
		await runner.load([{ name: "context-test", path: entry, source: "path" }]);
		expect(
			await runner.executeCommand("where", "", {
				sessionId: "first",
				cwd: "/first",
			}),
		).toBe("first|/first");
		expect(
			await runner.executeCommand("where", "", {
				sessionId: "second",
				cwd: "/second",
			}),
		).toBe("second|/second");
		expect(await runner.executeCommand("where", "")).toBe("startup|/startup");
	} finally {
		runner.destroy();
		rmSync(directory, { recursive: true, force: true });
	}
});

test("native tool adapters preserve read-only classification and cancellation context", async () => {
	const directory = mkdtempSync(join(tmpdir(), "logician-tool-context-"));
	const runner = new ExtensionRunner({
		sessionId: "session",
		cwd: "/workspace",
	});
	try {
		const entry = join(directory, "extension.ts");
		writeFileSync(
			entry,
			`export default api => { api.registerTool({ name: "signal_probe", readOnly: true, description: "Read cancellation state", parameters: { type: "object" }, execute: async (_id, _args, ctx) => ({ content: String(ctx.signal?.aborted) }) }); };`,
		);
		await runner.load([{ name: "signal-test", path: entry, source: "path" }]);
		const tools = resolveRuntimeTools(
			{
				getExtensionRunner: () => runner,
				getCwd: () => "/workspace",
				getSessionId: () => "session",
			} as unknown as ExtensionRuntimeDeps,
			{ tools: [] } as unknown as AgentConfig,
		);
		const tool = tools[0];
		if (!tool) throw new Error("Native tool was not loaded");
		expect(tool.readOnly).toBe(true);
		const controller = new AbortController();
		expect(await tool.execute({}, { signal: controller.signal })).toMatchObject(
			{ content: "false" },
		);
		controller.abort(new Error("cancelled before execution"));
		await expect(
			tool.execute({}, { signal: controller.signal }),
		).rejects.toThrow("cancelled before execution");
	} finally {
		runner.destroy();
		rmSync(directory, { recursive: true, force: true });
	}
});

test("extension notifications reach the host and stop after unload", async () => {
	const directory = mkdtempSync(join(tmpdir(), "logician-extension-notify-"));
	const notifications: string[] = [];
	const runner = new ExtensionRunner({
		sessionId: "notify",
		cwd: directory,
		notify: (message, type = "info") => {
			notifications.push(`${type}:${message}`);
		},
	});
	try {
		const path = join(directory, "notify.ts");
		writeFileSync(
			path,
			`export default api => {
			api.registerCommand({ name: "notify", description: "Notify", handler: (_args, ctx) => { ctx.ui.notify("command progress", "warning"); return "ok"; } });
			api.on("agent_start", (_event, ctx) => ctx.ui.notify("hook progress"));
		};`,
		);
		await runner.load([{ name: "notify", path, source: "path" }]);
		const command = runner.getCommands()[0];
		if (!command) throw new Error("Missing notify command");
		expect(await runner.executeCommand("notify", "")).toBe("ok");
		await runner.emit({
			type: "agent_start",
			context: { sessionId: "notify", cwd: directory },
		});
		expect(notifications).toEqual([
			"warning:command progress",
			"info:hook progress",
		]);
		runner.destroy();
		await command.handler("", {
			cwd: directory,
			sessionId: "late",
			ui: {} as never,
		});
		expect(notifications).toHaveLength(2);
	} finally {
		runner.destroy();
		rmSync(directory, { recursive: true, force: true });
	}
});
