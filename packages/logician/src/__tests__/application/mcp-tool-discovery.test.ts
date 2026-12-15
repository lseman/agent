import { expect, spyOn, test } from "bun:test";
import { McpToolDiscovery } from "../../application/support/mcp-tool-discovery.ts";
import { ToolRouter } from "../../application/support/tool-router.ts";
import type { RuntimeEvent } from "../../engine/contracts/events.ts";
import type { Tool } from "../../engine/index.ts";
import type { McpLoadResult } from "../../features/mcp/mcp-server-registry.ts";
import { McpServerRegistry } from "../../features/mcp/mcp-server-registry.ts";

for (const closeEarly of [false, true]) {
	test(`MCP discovery coalesces callers and ${closeEarly ? "suppresses late results after close" : "publishes one complete result"}`, async () => {
		const previous = process.env.LOGICIAN_MCP;
		delete process.env.LOGICIAN_MCP;
		const pending = Promise.withResolvers<McpLoadResult>();
		let loads = 0;
		let closes = 0;
		let changed = 0;
		const events: RuntimeEvent[] = [];
		const added: Tool[] = [];
		const tool: Tool = {
			name: "remote",
			description: "remote",
			parameters: {},
			execute: async () => "ok",
		};
		const discovery = new McpToolDiscovery({
			cwd: "/fixture",
			registry: () => ({
				load: async () => {
					loads++;
					return pending.promise;
				},
				close: async () => {
					closes++;
				},
			}),
			toolNames: () => [],
			addTool: value => added.push(value),
			contextChanged: () => {
				changed++;
			},
			emit: event => events.push(event),
			isDisposed: () => false,
		});
		try {
			const first = discovery.load();
			expect(discovery.load()).toBe(first);
			expect(loads).toBe(1);
			expect(discovery.loading).toBe(true);
			if (closeEarly) await discovery.close();
			pending.resolve({
				tools: [tool],
				servers: 1,
				errors: ["another server unavailable"],
			});
			await first;
			expect(discovery.loading).toBe(false);
			expect(discovery.loaded).toBe(!closeEarly);
			expect(added).toEqual(closeEarly ? [] : [tool]);
			expect(changed).toBe(closeEarly ? 0 : 1);
			expect(events).toHaveLength(closeEarly ? 0 : 1);
			if (closeEarly) {
				expect(discovery.context).toBe("");
				expect(discovery.serverCount).toBe(0);
			} else {
				expect(discovery.context).toContain("another server unavailable");
				expect(discovery.serverCount).toBe(1);
			}
			await discovery.load();
			expect(loads).toBe(1);
			expect(closes).toBe(closeEarly ? 1 : 0);
		} finally {
			if (previous === undefined) delete process.env.LOGICIAN_MCP;
			else process.env.LOGICIAN_MCP = previous;
		}
	});
}

for (const boundary of ["toolNames", "addTool", "contextChanged"] as const) {
	for (const action of ["close", "dispose"] as const) {
		test(`MCP publication stops when ${boundary} triggers ${action}`, async () => {
			const previous = process.env.LOGICIAN_MCP;
			delete process.env.LOGICIAN_MCP;
			let disposed = false;
			let names = 0;
			let contexts = 0;
			const added: string[] = [];
			const events: RuntimeEvent[] = [];
			let closing: Promise<void> | undefined;
			const interrupt = () => {
				if (action === "dispose") disposed = true;
				else closing = discovery.close();
			};
			const makeTool = (name: string): Tool => ({
				name,
				description: name,
				parameters: {},
				execute: async () => "ok",
			});
			const discovery = new McpToolDiscovery({
				cwd: "/fixture",
				registry: () => ({
					load: async () => ({
						tools: [makeTool("first"), makeTool("second")],
						servers: 1,
						errors: [],
					}),
					close: async () => {},
				}),
				toolNames: () => {
					if (++names === 2 && boundary === "toolNames") interrupt();
					return [];
				},
				addTool: tool => {
					added.push(tool.name);
					if (boundary === "addTool") interrupt();
				},
				contextChanged: () => {
					contexts++;
					if (boundary === "contextChanged") interrupt();
				},
				emit: event => events.push(event),
				isDisposed: () => disposed,
			});
			try {
				await discovery.load();
				await closing;
				expect(discovery.loaded).toBe(false);
				expect(events).toEqual([]);
				expect(added).toEqual(
					boundary === "toolNames"
						? []
						: boundary === "addTool"
							? ["first"]
							: ["first", "second"],
				);
				expect(contexts).toBe(boundary === "contextChanged" ? 1 : 0);
			} finally {
				if (previous === undefined) delete process.env.LOGICIAN_MCP;
				else process.env.LOGICIAN_MCP = previous;
			}
		});
	}
}

test("MCP shutdown shares one cleanup operation and closes admission immediately", async () => {
	let closes = 0;
	let loads = 0;
	const released = Promise.withResolvers<void>();
	const discovery = new McpToolDiscovery({
		cwd: "/fixture",
		registry: () => ({
			load: async () => {
				loads++;
				return { tools: [], servers: 0, errors: [] };
			},
			close: async () => {
				closes++;
				await released.promise;
			},
		}),
		toolNames: () => [],
		addTool: () => {},
		contextChanged: () => {},
		emit: () => {},
		isDisposed: () => false,
	});
	const first = discovery.close();
	expect(discovery.close()).toBe(first);
	await discovery.load();
	expect(loads).toBe(0);
	expect(closes).toBe(1);
	released.resolve();
	await first;
	expect(discovery.close()).toBe(first);
});

for (const boundary of ["load", "addTool", "contextChanged"] as const) {
	test(`failed MCP ${boundary} settles loading and preserves one-shot error identity`, async () => {
		const previous = process.env.LOGICIAN_MCP;
		delete process.env.LOGICIAN_MCP;
		const marker = new Error("discovery failed");
		let loads = 0;
		const discovery = new McpToolDiscovery({
			cwd: "/fixture",
			registry: () => ({
				load: async () => {
					loads++;
					if (boundary === "load") throw marker;
					return {
						tools: [
							{
								name: "remote",
								description: "remote",
								parameters: {},
								execute: async () => "ok",
							},
						],
						servers: 1,
						errors: [],
					};
				},
				close: async () => {},
			}),
			toolNames: () => [],
			addTool: () => {
				if (boundary === "addTool") throw marker;
			},
			contextChanged: () => {
				if (boundary === "contextChanged") throw marker;
			},
			emit: () => {},
			isDisposed: () => false,
		});
		try {
			expect(discovery.attempted).toBe(false);
			const pending = discovery.load();
			expect(discovery.loading).toBe(true);
			await expect(pending).rejects.toBe(marker);
			expect(discovery.attempted).toBe(true);
			expect(discovery.loading).toBe(false);
			expect(discovery.loaded).toBe(false);
			expect(discovery.load()).toBe(pending);
			await expect(discovery.load()).rejects.toBe(marker);
			expect(loads).toBe(1);
		} finally {
			if (previous === undefined) delete process.env.LOGICIAN_MCP;
			else process.env.LOGICIAN_MCP = previous;
		}
	});
}

test("router construction stays idle and explicit discovery preserves failure identity", async () => {
	const previous = process.env.LOGICIAN_MCP;
	delete process.env.LOGICIAN_MCP;
	const marker = new Error("prewarm transport failed");
	const load = spyOn(McpServerRegistry.prototype, "load").mockRejectedValue(
		marker,
	);
	const events: RuntimeEvent[] = [];
	const router = new ToolRouter({
		cwd: process.cwd(),
		sessionId: "failure-test",
		projectTrusted: false,
		tools: [
			{
				name: "noop",
				description: "noop",
				parameters: {},
				execute: async () => "ok",
			},
		],
		emit: event => events.push(event),
		onToolAdded: () => {},
		onContextChanged: () => {},
	});
	try {
		await new Promise(resolve => setImmediate(resolve));
		expect(router.hasMcpLoadStarted()).toBe(false);
		expect(load).not.toHaveBeenCalled();
		await expect(router.loadMcpToolsOnce()).rejects.toBe(marker);
		expect(router.hasMcpLoadStarted()).toBe(true);
		expect(router.isMcpLoading()).toBe(false);
		expect(router.isMcpLoaded()).toBe(false);
		expect(events).toEqual([]);
		await expect(router.loadMcpToolsOnce()).rejects.toBe(marker);
		expect(load).toHaveBeenCalledTimes(1);
	} finally {
		load.mockRestore();
		await router.close();
		if (previous === undefined) delete process.env.LOGICIAN_MCP;
		else process.env.LOGICIAN_MCP = previous;
	}
});
