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
		controller.abort();
		expect(await tool.execute({}, { signal: controller.signal })).toMatchObject(
			{ content: "true" },
		);
	} finally {
		runner.destroy();
		rmSync(directory, { recursive: true, force: true });
	}
});
