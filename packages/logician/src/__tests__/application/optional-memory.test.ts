import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	RegisteredCommand,
	RegisteredTool,
} from "../../engine/index.ts";
import { createMemoryExtension } from "../../features/memoriam/extension.ts";
import { createInternalUrlRouter } from "../../resources/default-router.ts";

test("coding resource routing does not expose memory", () => {
	expect(createInternalUrlRouter().hasScheme("memory")).toBe(false);
});

test("memory extension validates input before starting its optional worker", async () => {
	const tools: RegisteredTool[] = [];
	const commands: RegisteredCommand[] = [];
	const api: Pick<ExtensionAPI, "registerTool" | "registerCommand" | "unload"> =
		{
			registerCommand: command => {
				commands.push(command);
			},
			registerTool: tool => {
				tools.push(tool);
			},
		};
	createMemoryExtension({ python: "/nonexistent/optional-memory-python" })(api);
	try {
		expect(commands.map(command => command.name)).toEqual(["memory", "obs"]);
		expect(tools.map(tool => tool.name)).toEqual([
			"retain",
			"recall",
			"memory_get",
		]);
		expect(tools.filter(tool => tool.readOnly).map(tool => tool.name)).toEqual([
			"recall",
			"memory_get",
		]);
		for (const tool of tools) {
			const result = await tool.execute(
				"call",
				{},
				{
					cwd: "/workspace",
					sessionId: "session",
					toolCall: { id: "call", name: tool.name, arguments: "{}" },
				},
			);
			expect(result.isError).toBe(true);
		}
	} finally {
		api.unload?.();
	}
});

test("memory extension carries the calling session into worker requests", async () => {
	const script = `const readline=require('node:readline');readline.createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);console.log(JSON.stringify({id:r.id,ok:true,result:r.method==='get_context'?JSON.stringify(r):{id:'memory',...r}}));});`;
	const tools: RegisteredTool[] = [];
	const api: Pick<ExtensionAPI, "registerTool" | "registerCommand" | "unload"> =
		{
			registerCommand: () => {},
			registerTool: tool => {
				tools.push(tool);
			},
		};
	createMemoryExtension({ python: process.execPath, args: ["-e", script] })(
		api,
	);
	try {
		for (const sessionId of ["first-session", "second-session"]) {
			const result = await tools[1].execute(
				"call",
				{ query: "project conventions" },
				{
					cwd: "/workspace",
					sessionId,
					toolCall: { id: "call", name: "recall", arguments: "{}" },
				},
			);
			expect(JSON.parse(result.content)).toMatchObject({
				session_id: sessionId,
				query: "project conventions",
				budget: 4000,
			});
		}
	} finally {
		api.unload?.();
	}
});

test("memory refuses pre-cancelled and post-unload calls without starting a worker", async () => {
	const tools: RegisteredTool[] = [],
		commands: RegisteredCommand[] = [];
	const api: Pick<ExtensionAPI, "registerTool" | "registerCommand" | "unload"> =
		{
			registerTool: tool => {
				tools.push(tool);
			},
			registerCommand: command => {
				commands.push(command);
			},
		};
	createMemoryExtension({ python: "/nonexistent/memory-worker" })(api);
	const controller = new AbortController();
	controller.abort(new Error("cancelled before memory"));
	for (const tool of tools) {
		await expect(
			tool.execute(
				"call",
				{},
				{
					cwd: "/workspace",
					sessionId: "session",
					signal: controller.signal,
					toolCall: { id: "call", name: tool.name, arguments: "{}" },
				},
			),
		).rejects.toThrow("cancelled before memory");
	}
	api.unload?.();
	for (const tool of tools) {
		expect(
			(
				await tool.execute(
					"call",
					{ query: "valid", ids: ["id"], items: [{ content: "fact" }] },
					{
						cwd: "/workspace",
						sessionId: "session",
						toolCall: { id: "call", name: tool.name, arguments: "{}" },
					},
				)
			).isError,
		).toBe(true);
	}
	for (const command of commands) {
		expect(
			await command.handler("stats", {
				cwd: "/workspace",
				sessionId: "session",
				ui: {} as never,
			}),
		).toBe("Memory extension is unloaded.");
	}
});

test("cancelling a blocked memory call retires its worker and permits recovery", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-memory-cancel-"));
	const marker = join(cwd, "started");
	const script = `const fs=require('node:fs');const readline=require('node:readline');readline.createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.query==='blocked'){fs.writeFileSync(${JSON.stringify(marker)},'started');return;}console.log(JSON.stringify({id:r.id,ok:true,result:'recovered'}));});`;
	const tools: RegisteredTool[] = [];
	const api: Pick<ExtensionAPI, "registerTool" | "registerCommand" | "unload"> =
		{
			registerTool: tool => {
				tools.push(tool);
			},
			registerCommand: () => {},
		};
	createMemoryExtension({
		python: process.execPath,
		args: ["-e", script],
		timeoutMs: 5000,
	})(api);
	const recall = tools.find(tool => tool.name === "recall");
	if (!recall) throw new Error("Missing recall");
	const controller = new AbortController();
	const ctx = {
		cwd,
		sessionId: "session",
		toolCall: { id: "call", name: "recall", arguments: "{}" },
	};
	try {
		const blocked = recall
			.execute(
				"call",
				{ query: "blocked" },
				{ ...ctx, signal: controller.signal },
			)
			.then(
				() => false,
				() => true,
			);
		const deadline = Date.now() + 1000;
		while (!existsSync(marker) && Date.now() < deadline) await Bun.sleep(5);
		expect(existsSync(marker)).toBe(true);
		controller.abort();
		expect(await blocked).toBe(true);
		expect(
			(await recall.execute("call", { query: "after" }, ctx)).content,
		).toBe("recovered");
	} finally {
		controller.abort();
		api.unload?.();
		rmSync(cwd, { recursive: true, force: true });
	}
});
