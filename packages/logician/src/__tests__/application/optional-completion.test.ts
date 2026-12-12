import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "../../engine/extensions/event-bus.ts";
import type { ExtensionAPI, RegisteredTool } from "../../engine/index.ts";
import { createCompletionExtension } from "../../features/eval/extension.ts";
import { createKernelManager } from "../../features/eval/kernel-manager.ts";
import { createDefaultTools } from "../../tools/default-tools.ts";

test("coding defaults omit model experiment tools even with coding kernels", async () => {
	const kernels = createKernelManager();
	try {
		const names = createDefaultTools({ kernelManager: kernels }).map(
			tool => tool.name,
		);
		expect(names).toContain("eval");
		expect(names).toContain("workpool");
		expect(names).not.toContain("completion");
		expect(names).not.toContain("wait");
	} finally {
		await kernels.stop();
	}
});

test("model experiments are explicit, session-isolated, and close on unload", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-completion-extension-"));
	let requests = 0;
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			requests++;
			const body = (await request.json()) as { model: string };
			expect(body.model).toBe("experiment-model");
			return Response.json({
				choices: [{ message: { content: "experiment marker" } }],
			});
		},
	});
	const tools: RegisteredTool[] = [];
	const api = {
		registerTool: (tool: RegisteredTool) => tools.push(tool),
		events: createEventBus(),
	} as Pick<ExtensionAPI, "registerTool" | "events" | "unload">;
	createCompletionExtension({
		cwd,
		baseUrl: server.url.toString(),
		model: "experiment-model",
		jsPath: process.execPath,
	})(api);
	const call = (
		name: string,
		args: Record<string, unknown>,
		sessionId = "first",
	) => {
		const tool = tools.find(item => item.name === name);
		if (!tool) throw new Error(`Missing ${name}`);
		return tool.execute("call", args, {
			cwd,
			sessionId,
			toolCall: { id: "call", name, arguments: JSON.stringify(args) },
		});
	};
	try {
		expect(requests).toBe(0);
		expect((await call("completion", {})).isError).toBe(true);
		expect(requests).toBe(0);
		const started = await call("completion", { prompt: "test" });
		const handle = started.content.match(/Handle: (\S+)/)?.[1];
		if (!handle) throw new Error(started.content);
		const result = await call("wait", { handles: [handle], consume: true });
		expect(result.content).toContain("experiment marker");
		expect(requests).toBe(1);
		const other = await call(
			"wait",
			{ handles: [handle], timeout_ms: 0 },
			"second",
		);
		expect(other.content).not.toContain("experiment marker");
		api.unload?.();
		expect((await call("completion", { prompt: "late" })).isError).toBe(true);
		expect(requests).toBe(1);
	} finally {
		api.unload?.();
		server.stop(true);
		rmSync(cwd, { recursive: true, force: true });
	}
});
