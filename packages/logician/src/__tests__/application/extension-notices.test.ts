import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeContext } from "../../application/capability-context.ts";
import type { RuntimeEvent } from "../../engine/contracts/events.ts";

test("native extension notifications use the runtime notice stream", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-extension-notice-"));
	const directory = join(cwd, ".logician", "extensions");
	mkdirSync(directory, { recursive: true });
	writeFileSync(
		join(directory, "notice.ts"),
		`export default api => api.registerCommand({ name: "progress", description: "Progress", handler: (_args, ctx) => { ctx.ui.notify("Working"); ctx.ui.notify("Check result", "warning"); ctx.ui.notify("Failed", "error"); return "done"; } });`,
	);
	const events: RuntimeEvent[] = [];
	const context = createRuntimeContext({
		cwd,
		sessionId: "notices",
		projectTrusted: true,
		opts: {
			baseUrl: "http://127.0.0.1:1",
			model: "unused",
			repositoryMap: { enabled: false },
		},
		emit: event => {
			events.push(event);
		},
	});
	try {
		await context.extensions.initialize();
		await context.extensions.getLoadPromise();
		expect(await context.extensions.executeCommand("progress", "")).toBe(
			"done",
		);
		expect(events).toEqual([
			{ type: "notice", label: "Extension", text: "Working", level: "info" },
			{
				type: "notice",
				label: "Extension",
				text: "Check result",
				level: "warn",
			},
			{ type: "notice", label: "Extension", text: "Failed", level: "error" },
		]);
	} finally {
		context.extensions.runner?.destroy();
		context.lsp.close();
		context.interactions.denyPending();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("extension failures become notices while remaining handlers continue", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-extension-errors-"));
	const directory = join(cwd, ".logician", "extensions");
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "broken.ts"), "export default 42;");
	writeFileSync(
		join(directory, "working.ts"),
		`export default api => {
		api.registerCommand({ name: "working", description: "Still works", handler: () => "ok" });
		api.on("agent_start", () => { throw new Error("lifecycle failure"); });
		api.on("agent_start", (_event, ctx) => ctx.ui.notify("handler survived"));
		api.events.on("probe", () => { throw new Error("sync failure"); });
		api.events.on("probe", async () => { throw new Error("async failure"); });
	};`,
	);
	const events: RuntimeEvent[] = [];
	const settled = Promise.withResolvers<void>();
	const errors = spyOn(console, "error").mockImplementation(() => {});
	const context = createRuntimeContext({
		cwd,
		sessionId: "errors",
		projectTrusted: true,
		opts: {
			baseUrl: "http://127.0.0.1:1",
			model: "unused",
			repositoryMap: { enabled: false },
		},
		emit: event => {
			events.push(event);
			if (event.type === "notice" && event.text.includes("async failure"))
				settled.resolve();
		},
	});
	try {
		await context.extensions.initialize();
		await context.extensions.getLoadPromise();
		await context.extensions.runner?.emit({
			type: "agent_start",
			context: { cwd, sessionId: "errors" },
		});
		context.extensions.runner?.events.emit("probe");
		await settled.promise;
		const messages = events
			.filter(event => event.type === "notice")
			.map(event => event.text);
		expect(
			messages.some(message =>
				message.includes('Failed to load extension "broken"'),
			),
		).toBe(true);
		for (const text of [
			"lifecycle failure",
			"handler survived",
			"sync failure",
			"async failure",
		]) {
			expect(messages.some(message => message.includes(text))).toBe(true);
		}
		expect(await context.extensions.executeCommand("working", "")).toBe("ok");
		expect(errors).not.toHaveBeenCalled();
	} finally {
		context.extensions.runner?.destroy();
		context.lsp.close();
		context.interactions.denyPending();
		errors.mockRestore();
		rmSync(cwd, { recursive: true, force: true });
	}
});
