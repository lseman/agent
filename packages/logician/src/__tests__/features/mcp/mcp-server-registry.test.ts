import { test } from "bun:test";
import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Tool } from "../../../engine/index.ts";
import type { McpClient } from "../../../features/mcp/client.ts";
import { McpServerRegistry } from "../../../features/mcp/mcp-server-registry.ts";

function withIsolatedMcpEnvironment(
	run: (home: string, workspace: string) => Promise<void>,
): Promise<void> {
	const root = mkdtempSync(path.join(tmpdir(), "logician-mcp-manager-"));
	const home = path.join(root, "home");
	const workspace = path.join(root, "workspace");
	mkdirSync(path.join(home, ".logician"), { recursive: true });
	mkdirSync(workspace, { recursive: true });

	const previous = {
		HOME: process.env.HOME,
		LOGICIAN_CONFIG: process.env.LOGICIAN_CONFIG,
		LOGICIAN_MCP_CONFIG: process.env.LOGICIAN_MCP_CONFIG,
		MCP_CONFIG: process.env.MCP_CONFIG,
	};
	process.env.HOME = home;
	delete process.env.LOGICIAN_CONFIG;
	delete process.env.LOGICIAN_MCP_CONFIG;
	delete process.env.MCP_CONFIG;

	return run(home, workspace).finally(() => {
		for (const [name, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(root, { recursive: true, force: true });
	});
}

void test("MCP snapshot merges plugin, global, and project servers with project precedence", async () => {
	await withIsolatedMcpEnvironment(async (home, workspace) => {
		const globalPath = path.join(home, ".logician", "settings.json");
		const projectPath = path.join(workspace, ".mcp.json");
		writeFileSync(
			globalPath,
			JSON.stringify({
				mcpServers: {
					global: { command: "global-mcp" },
					shared: { command: "global-shared" },
				},
			}),
		);
		writeFileSync(
			projectPath,
			JSON.stringify({
				mcpServers: {
					project: { command: "project-mcp" },
					shared: { command: "project-shared" },
				},
			}),
		);

		const manager = new McpServerRegistry({
			loadPluginConfigs: async () => ({
				plugin: { command: "plugin-mcp" },
				shared: { command: "plugin-shared" },
			}),
		});
		const snapshot = await manager.getSnapshot(workspace);
		const byName = Object.fromEntries(
			snapshot.servers.map(server => [server.serverName, server]),
		);

		assert.deepEqual(Object.keys(byName).sort(), [
			"global",
			"plugin",
			"project",
			"shared",
		]);
		assert.equal(byName.shared.server.command, "project-shared");
		assert.equal(byName.plugin.configPath, undefined);
		assert.equal(byName.global.configPath, globalPath);
		assert.equal(byName.project.configPath, projectPath);
		assert.equal(snapshot.configPath, projectPath);
	});
});

void test("MCP snapshot includes loaded plugin-provided servers", async () => {
	await withIsolatedMcpEnvironment(async (_home, workspace) => {
		const manager = new McpServerRegistry({
			loadPluginConfigs: async () => ({
				plugin_example_server: { command: "plugin-mcp" },
			}),
		});
		const client: McpClient = {
			name: "plugin_example_server",
			initialize: async () => {},
			listTools: async () => [
				{
					name: "search",
					description: "Search",
					inputSchema: {},
				},
			],
			callTool: async () => ({}),
			close: () => {},
		};
		(manager as unknown as { clients: McpClient[] }).clients = [client];

		const snapshot = await manager.getSnapshot(workspace);

		assert.equal(snapshot.servers.length, 1);
		assert.equal(snapshot.servers[0]?.serverName, "plugin_example_server");
		assert.equal(snapshot.servers[0]?.loaded, true);
		assert.equal(snapshot.servers[0]?.toolCount, 1);
		assert.deepEqual(snapshot.loadedServers, {
			plugin_example_server: { toolCount: 1 },
		});
	});
});

void test("servers getter reports real tool counts (used by mcp:// listing)", async () => {
	await withIsolatedMcpEnvironment(async () => {
		const manager = new McpServerRegistry();
		const client: McpClient = {
			name: "alpha",
			initialize: async () => {},
			listTools: async () => [],
			callTool: async () => ({}),
			close: () => {},
		};
		(manager as unknown as { clients: McpClient[] }).clients = [client];
		(manager as unknown as { tools: Tool[] }).tools = [
			{
				name: "alpha__search",
				origin: { kind: "mcp", server: "alpha", tool: "search" },
				description: "",
				parameters: {},
				execute: async () => "",
			},
			{
				name: "alpha__fetch",
				origin: { kind: "mcp", server: "alpha", tool: "fetch" },
				description: "",
				parameters: {},
				execute: async () => "",
			},
			{
				name: "beta__other",
				origin: { kind: "mcp", server: "beta", tool: "other" },
				description: "",
				parameters: {},
				execute: async () => "",
			},
		];

		assert.equal(manager.servers.length, 1);
		assert.equal(manager.servers[0]?.serverName, "alpha");
		assert.equal(manager.servers[0]?.toolCount, 2);
	});
});

void test("MCP snapshot asks live servers for tools concurrently", async () => {
	await withIsolatedMcpEnvironment(async (_home, workspace) => {
		let started = 0;
		let release!: () => void;
		const gate = new Promise<void>(resolve => {
			release = resolve;
		});
		const client = (name: string): McpClient => ({
			name,
			initialize: async () => {},
			listTools: async () => {
				started++;
				await gate;
				return [];
			},
			callTool: async () => ({}),
			close: () => {},
		});
		const manager = new McpServerRegistry({
			loadPluginConfigs: async () => ({
				first: { command: "first" },
				second: { command: "second" },
			}),
		});
		(manager as unknown as { clients: McpClient[] }).clients = [
			client("first"),
			client("second"),
		];

		const snapshotPromise = manager.getSnapshot(workspace);
		await new Promise<void>(resolve => setImmediate(resolve));
		assert.equal(started, 2);
		release();
		await snapshotPromise;
	});
});

void test("toggling a global MCP from a project workspace updates its defining file", async () => {
	await withIsolatedMcpEnvironment(async (home, workspace) => {
		const globalPath = path.join(home, ".logician", "settings.json");
		const projectPath = path.join(workspace, ".mcp.json");
		writeFileSync(
			globalPath,
			`{
				// Explicit inference choices must survive an MCP toggle.
				"inferenceMode": "thinking-coding",
				"thinkingLevel": "xhigh",
				"mcpServers": { "global": { "command": "global-mcp" } }
			}`,
		);
		writeFileSync(
			projectPath,
			JSON.stringify({
				mcpServers: { project: { command: "project-mcp" } },
			}),
		);
		const manager = new McpServerRegistry({
			loadPluginConfigs: async () => ({}),
		});

		await manager.setServerEnabled("global", false, workspace);

		const global = JSON.parse(readFileSync(globalPath, "utf8"));
		const project = JSON.parse(readFileSync(projectPath, "utf8"));
		assert.equal(global.mcpServers.global.enabled, false);
		assert.equal(global.inferenceMode, "thinking-coding");
		assert.equal(global.thinkingLevel, "xhigh");
		assert.equal(project.mcpServers.global, undefined);
	});
});

void test("MCP close during config discovery never creates a late client", async () => {
	await withIsolatedMcpEnvironment(async (_home, workspace) => {
		const configs =
			Promise.withResolvers<
				Record<
					string,
					import("../../../features/mcp/client.ts").McpServerConfig
				>
			>();
		let created = false;
		const registry = new McpServerRegistry({
			loadPluginConfigs: () => configs.promise,
			createClient: () => {
				created = true;
				throw new Error("late client");
			},
		});
		const loading = registry.load(workspace);
		registry.close();
		configs.resolve({ late: { command: "unused" } });
		const result = await loading;
		assert.equal(created, false);
		assert.deepEqual(result.tools, []);
		assert.equal(result.servers, 0);
	});
});

void test("MCP close owns connecting clients and prevents late tool publication", async () => {
	await withIsolatedMcpEnvironment(async (_home, workspace) => {
		const entered = Promise.withResolvers<void>();
		const initialized = Promise.withResolvers<void>();
		let closed = false;
		let listed = false;
		const registry = new McpServerRegistry({
			loadPluginConfigs: async () => ({ late: { command: "unused" } }),
			createClient: name => ({
				name,
				initialize: async () => {
					entered.resolve();
					await initialized.promise;
				},
				listTools: async () => {
					listed = true;
					return [];
				},
				callTool: async () => ({}),
				close: () => {
					closed = true;
				},
			}),
		});
		const first = registry.load(workspace);
		const second = registry.load(workspace);
		await entered.promise;
		registry.close();
		assert.equal(closed, true);
		initialized.resolve();
		const results = await Promise.all([first, second]);
		assert.equal(listed, false);
		assert.deepEqual(
			results.map(result => result.servers),
			[0, 0],
		);
		assert.deepEqual(registry.clients, []);
	});
});

void test("MCP discovery bounds parallel setup and allocates collision names in configuration order", async () => {
	await withIsolatedMcpEnvironment(async (_home, workspace) => {
		const gates = Array.from({ length: 8 }, () =>
			Promise.withResolvers<void>(),
		);
		const started = Promise.withResolvers<void>();
		const restListed = Promise.withResolvers<void>();
		let active = 0;
		let maximum = 0;
		let admitted = 0;
		let listed = 0;
		const registry = new McpServerRegistry({
			loadPluginConfigs: async () =>
				Object.fromEntries(
					gates.map((_, index) => [`s${index}`, { command: "unused" }]),
				),
			createClient: name => ({
				name,
				initialize: async () => {
					const index = Number(name.slice(1));
					active++;
					maximum = Math.max(maximum, active);
					if (++admitted === 4) started.resolve();
					await gates[index]?.promise;
					active--;
				},
				listTools: async () => {
					if (name !== "s0" && ++listed === 7) restListed.resolve();
					return [
						{
							name: "search",
							description: "search",
							inputSchema: { type: "object" },
						},
					];
				},
				callTool: async () => ({}),
				close: () => {},
			}),
		});
		try {
			const loading = registry.load(workspace);
			await started.promise;
			assert.equal(admitted, 4);
			assert.equal(maximum, 4);
			for (const gate of gates.slice(1)) gate.resolve();
			await restListed.promise;
			gates[0]?.resolve();
			const result = await loading;
			assert.equal(maximum, 4);
			assert.deepEqual(
				result.tools.map(tool => tool.name),
				[
					"search",
					...Array.from({ length: 7 }, (_, index) => `s${index + 1}__search`),
				],
			);
		} finally {
			for (const gate of gates) gate.resolve();
			registry.close();
		}
	});
});

void test("shutdown cancels connecting clients and prevents queued server setup", async () => {
	await withIsolatedMcpEnvironment(async (_home, workspace) => {
		const started = Promise.withResolvers<void>();
		let created = 0;
		let closed = 0;
		const registry = new McpServerRegistry({
			loadPluginConfigs: async () =>
				Object.fromEntries(
					Array.from({ length: 8 }, (_, index) => [
						`s${index}`,
						{ command: "unused" },
					]),
				),
			createClient: name => {
				const gate = Promise.withResolvers<void>();
				created++;
				return {
					name,
					initialize: async () => {
						if (created === 4) started.resolve();
						await gate.promise;
					},
					listTools: async () => [],
					callTool: async () => ({}),
					close: () => {
						closed++;
						gate.reject(new Error("closed"));
					},
				};
			},
		});
		const loading = registry.load(workspace);
		await started.promise;
		registry.close();
		const result = await loading;
		assert.equal(created, 4);
		assert.ok(closed >= 4);
		assert.equal(result.servers, 0);
		assert.deepEqual(result.tools, []);
	});
});
