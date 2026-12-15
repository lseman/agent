// ── MCP Manager ───────────────────────────────────────────────────────────
// High-level MCP server management: load servers, create tools, manage config.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
	type PluginRuntime,
	runPluginBackend,
} from "../../adapters/claude-code/runtime.ts";
import { updateConfigFile } from "../../configuration/config-store.ts";
import type { Tool } from "../../engine/index.ts";
import { parseJsonWithComments } from "../../utilities/json-utils.ts";
import {
	allocateMcpToolName,
	createMcpClient,
	createMcpTool,
	type McpClient,
	type McpResourceListResult,
	type McpResourceReadResult,
	type McpServerConfig,
	type McpToolDefinition,
} from "./client.ts";

export interface McpLoadResult {
	tools: Tool[];
	servers: number;
	errors: string[];
}

export interface McpServerInfo {
	serverName: string;
	server: McpServerConfig;
	enabled: boolean;
	toolCount: number;
	loaded: boolean;
	configPath?: string;
	error?: string;
}

export interface McpSnapshotResult {
	configPath: string;
	servers: McpServerInfo[];
	loadedServers: Record<string, { toolCount: number }>;
	errors: string[];
}

export interface McpToggleResult {
	status: string;
	message: string;
	configPath: string;
	servers: McpServerInfo[];
	loadedServers: Record<string, { toolCount: number }>;
}

interface ResolvedMcpConfigs {
	configs: Record<string, McpServerConfig>;
	configPaths: Record<string, string | undefined>;
	primaryConfigPath: string;
}

function findProjectMcpConfig(cwd: string): string | null {
	const envPath =
		process.env.LOGICIAN_MCP_CONFIG ||
		process.env.MCP_CONFIG ||
		process.env.LOGICIAN_CONFIG;
	if (envPath) {
		const resolved = resolve(
			envPath.replace(/^~(?=$|\/)/, process.env.HOME || ""),
		);
		return existsSync(resolved) ? resolved : null;
	}
	let dir = resolve(cwd);
	while (true) {
		const logicianConfig = join(dir, ".logician.json");
		if (existsSync(logicianConfig)) return logicianConfig;
		const mcpJson = join(dir, ".mcp.json");
		if (existsSync(mcpJson)) return mcpJson;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

function readMcpServerConfigs(
	configPath: string,
): Record<string, McpServerConfig> {
	const raw = parseJsonWithComments<Record<string, unknown>>(
		readFileSync(configPath, "utf8"),
	);
	const configs = raw.mcpServers ?? raw.mcp;
	return configs && typeof configs === "object"
		? (configs as Record<string, McpServerConfig>)
		: {};
}

function fileMcpConfigPaths(cwd: string): string[] {
	const envPath =
		process.env.LOGICIAN_MCP_CONFIG ||
		process.env.MCP_CONFIG ||
		process.env.LOGICIAN_CONFIG;
	const projectPath = findProjectMcpConfig(cwd);
	if (envPath) return projectPath ? [projectPath] : [];

	const paths: string[] = [];
	const home = process.env.HOME;
	if (home) {
		const globalSettings = join(home, ".logician", "settings.json");
		if (existsSync(globalSettings)) paths.push(globalSettings);
		const userMcpJson = join(home, ".logician", "mcp.json");
		if (existsSync(userMcpJson)) paths.push(userMcpJson);
	}
	if (projectPath) paths.push(projectPath);
	return paths;
}

/** Recursively expand ${CLAUDE_PLUGIN_ROOT} in a plugin's server config. */
function expandPluginRoot<T>(value: T, root: string): T {
	if (typeof value === "string") {
		return value.replaceAll(/\$\{CLAUDE_PLUGIN_ROOT\}/g, root) as T;
	}
	if (Array.isArray(value)) {
		return value.map(item => expandPluginRoot(item, root)) as T;
	}
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			out[k] = expandPluginRoot(v, root);
		}
		return out as T;
	}
	return value;
}

/**
 * Collect MCP servers declared by enabled Claude Code plugins — from the
 * plugin's .mcp.json and/or its manifest's mcpServers map. Servers are
 * namespaced plugin_<plugin>_<server> (Claude Code convention) and get
 * CLAUDE_PLUGIN_ROOT in their environment.
 */
async function loadPluginMcpServerConfigs(
	command: typeof runPluginBackend = runPluginBackend,
): Promise<Record<string, McpServerConfig>> {
	const out: Record<string, McpServerConfig> = {};
	try {
		const registry = await command("list", []);
		for (const plugin of registry.plugins || []) {
			if (plugin.enabled === false || plugin.on_disk === false) continue;
			const installPath = String(plugin.install_path || "");
			const pluginName = String(plugin.name || plugin.plugin_id || "");
			if (!installPath || !pluginName) continue;

			const servers: Record<string, unknown> = {};
			try {
				const raw = parseJsonWithComments(
					readFileSync(join(installPath, ".mcp.json"), "utf8"),
				) as Record<string, unknown>;
				const map =
					raw?.mcpServers && typeof raw.mcpServers === "object"
						? raw.mcpServers
						: raw;
				if (map && typeof map === "object") Object.assign(servers, map);
			} catch (_e: unknown) {
				// No .mcp.json — fine.
			}
			try {
				const manifest = parseJsonWithComments(
					readFileSync(
						join(installPath, ".claude-plugin", "plugin.json"),
						"utf8",
					),
				) as Record<string, unknown>;
				if (manifest?.mcpServers && typeof manifest.mcpServers === "object") {
					Object.assign(servers, manifest.mcpServers);
				}
			} catch (_e: unknown) {
				// No manifest — fine.
			}

			for (const [name, config] of Object.entries(servers)) {
				if (!config || typeof config !== "object") continue;
				const expanded = expandPluginRoot(
					config as McpServerConfig,
					installPath,
				);
				expanded.env = {
					CLAUDE_PLUGIN_ROOT: installPath,
					...(expanded.env || {}),
				};
				out[`plugin_${pluginName}_${name}`] = expanded;
			}
		}
	} catch (_e: unknown) {
		// Plugin registry unavailable — plugin servers simply don't load.
	}
	return out;
}

let _instance: McpServerRegistry | undefined;

/** Set the global MCP server registry instance. */
export function setMcpRegistryInstance(instance: McpServerRegistry): void {
	_instance = instance;
}

/** Get the global MCP server registry instance. */
export function getMcpRegistryInstance(): McpServerRegistry | undefined {
	return _instance;
}
export class McpServerRegistry {
	private _clients: McpClient[] = [];
	private _tools: Tool[] = [];
	private loaded = false;
	private loadPromise: Promise<McpLoadResult> | null = null;
	private closed = false;
	private readonly connecting = new Set<McpClient>();
	private readonly createClient: typeof createMcpClient;

	get clients(): McpClient[] {
		return this._clients;
	}

	// Setter for test access — do not use in production code.
	set clients(value: McpClient[]) {
		this._clients = value;
	}

	// Setter for test access — do not use in production code.
	set tools(value: Tool[]) {
		this._tools = value;
	}

	/** Get server info derived from loaded clients. */
	get servers(): McpServerInfo[] {
		return this._clients.map(client => ({
			serverName: client.name,
			server: {} as McpServerConfig,
			enabled: true,
			toolCount: this._tools.filter(
				t => t.origin?.kind === "mcp" && t.origin.server === client.name,
			).length,
			loaded: true,
			configPath: "",
		}));
	}
	private errors: string[] = [];
	private readonly pluginConfigLoader: () => Promise<
		Record<string, McpServerConfig>
	>;

	constructor(
		options: {
			plugins?: Pick<PluginRuntime, "command">;
			loadPluginConfigs?: () => Promise<Record<string, McpServerConfig>>;
			createClient?: typeof createMcpClient;
		} = {},
	) {
		this.createClient = options.createClient ?? createMcpClient;
		this.pluginConfigLoader =
			options.loadPluginConfigs ??
			(() => loadPluginMcpServerConfigs(options.plugins?.command));
	}

	private async resolveConfigs(cwd: string): Promise<ResolvedMcpConfigs> {
		const pluginConfigs = await this.pluginConfigLoader();
		const configs = { ...pluginConfigs };
		const configPaths: Record<string, string | undefined> = Object.fromEntries(
			Object.keys(configs).map(name => [name, undefined]),
		);
		const paths = fileMcpConfigPaths(cwd);
		for (const configPath of paths) {
			let fromFile: Record<string, McpServerConfig> = {};
			try {
				fromFile = readMcpServerConfigs(configPath);
			} catch {
				continue;
			}
			for (const [name, config] of Object.entries(fromFile)) {
				configs[name] = config;
				configPaths[name] = configPath;
			}
		}
		return {
			configs,
			configPaths,
			primaryConfigPath: paths.at(-1) || "",
		};
	}

	async load(
		cwd: string,
		reservedToolNames: Iterable<string> = [],
	): Promise<McpLoadResult> {
		if (this.closed || this.loaded) {
			return {
				tools: this._tools,
				servers: this._clients.length,
				errors: this.errors,
			};
		}
		this.loadPromise ??= this.discover(cwd, reservedToolNames).catch(error => {
			this.loadPromise = null;
			throw error;
		});
		return this.loadPromise;
	}

	private async discover(
		cwd: string,
		reservedToolNames: Iterable<string>,
	): Promise<McpLoadResult> {
		const usedToolNames = new Set(reservedToolNames);

		// Project config wins over user and plugin-declared servers on name clash.
		const { configs } = await this.resolveConfigs(cwd);
		const entries = Object.entries(configs).filter(
			([, config]) => config.enabled !== false,
		);
		const results: Array<
			{ client: McpClient; defs: McpToolDefinition[] } | undefined
		> = new Array(entries.length);
		const failures: Array<string | undefined> = new Array(entries.length);
		let next = 0;
		const worker = async (): Promise<void> => {
			while (!this.closed) {
				const index = next++;
				const entry = entries[index];
				if (!entry) return;
				const [name, config] = entry;
				let client: McpClient | null = null;
				let retained = false;
				try {
					client = this.createClient(name, config, cwd);
					this.connecting.add(client);
					await client.initialize();
					if (this.closed) continue;
					const defs = await client.listTools();
					if (this.closed) continue;
					results[index] = { client, defs };
					retained = true;
				} catch (error) {
					if (!this.closed)
						failures[index] =
							`${name}: ${error instanceof Error ? error.message : String(error)}`;
				} finally {
					if (client && !retained) {
						this.connecting.delete(client);
						client.close();
					}
				}
			}
		};
		// Probes and connection setup overlap, but registration follows configured
		// order so tool-name collisions cannot depend on server response timing.
		await Promise.all(
			Array.from({ length: Math.min(4, entries.length) }, () => worker()),
		);
		if (!this.closed) {
			for (const result of results) {
				if (!result) continue;
				for (const def of result.defs) {
					const exposedName = allocateMcpToolName(
						def.name,
						result.client.name,
						usedToolNames,
					);
					usedToolNames.add(exposedName);
					this._tools.push(createMcpTool(result.client, def, exposedName));
				}
				this.connecting.delete(result.client);
				this._clients.push(result.client);
			}
			this.errors.push(
				...failures.filter((error): error is string => error !== undefined),
			);
		}

		this.loaded = !this.closed;
		return {
			tools: this._tools,
			servers: this._clients.length,
			errors: this.errors,
		};
	}

	close(): void {
		this.closed = true;
		for (const client of this.connecting) client.close();
		this.connecting.clear();
		for (const client of this._clients) {
			client.close();
		}
		this._clients = [];
		this._tools = [];
	}

	async getSnapshot(cwd: string): Promise<McpSnapshotResult> {
		const { configs, configPaths, primaryConfigPath } =
			await this.resolveConfigs(cwd);

		const loadedEntries = await Promise.all(
			this._clients.map(
				async (client): Promise<[string, { toolCount: number }]> => {
					try {
						const tools = await client.listTools();
						return [client.name, { toolCount: tools.length }];
					} catch {
						return [client.name, { toolCount: 0 }];
					}
				},
			),
		);
		const loadedServers = Object.fromEntries(loadedEntries);

		const servers: McpServerInfo[] = Object.entries(configs).map(
			([name, server]) => {
				const enabled = server.enabled !== false;
				const loadedInfo = loadedServers[name];
				return {
					serverName: name,
					server,
					enabled,
					toolCount: loadedInfo?.toolCount ?? 0,
					loaded: !!loadedInfo,
					configPath: configPaths[name],
				};
			},
		);

		return {
			configPath: primaryConfigPath,
			servers,
			loadedServers,
			errors: this.errors,
		};
	}

	async setServerEnabled(
		serverName: string,
		enabled: boolean,
		cwd: string,
	): Promise<McpToggleResult> {
		const resolved = await this.resolveConfigs(cwd);
		const configPath = resolved.configPaths[serverName];
		if (!configPath) {
			if (serverName in resolved.configs) {
				throw new Error(
					`MCP server '${serverName}' is managed by a plugin; enable or disable the plugin instead.`,
				);
			}
			throw new Error(`MCP server '${serverName}' not found in config.`);
		}

		const updated = updateConfigFile(configPath, raw => {
			const configKey = raw.mcpServers ? "mcpServers" : "mcp";
			const config = (raw[configKey] as Record<string, McpServerConfig>) || {};
			if (!(serverName in config)) {
				throw new Error(`MCP server '${serverName}' not found in config.`);
			}
			raw[configKey] = {
				...config,
				[serverName]: { ...config[serverName], enabled },
			};
		});
		if (!updated) {
			throw new Error(`Failed to update MCP server '${serverName}' in config.`);
		}

		const loadedServers: Record<string, { toolCount: number }> = {};
		for (const client of this._clients) {
			try {
				const tools = await client.listTools();
				loadedServers[client.name] = { toolCount: tools.length };
			} catch {
				loadedServers[client.name] = { toolCount: 0 };
			}
		}

		const snapshot = await this.getSnapshot(cwd);
		const servers: McpServerInfo[] = snapshot.servers.map(server => ({
			...server,
			toolCount:
				loadedServers[server.serverName]?.toolCount ?? server.toolCount,
			loaded: server.serverName in loadedServers,
		}));

		return {
			status: enabled ? "enabled" : "disabled",
			message: `MCP server '${serverName}' has been ${enabled ? "enabled" : "disabled"}.`,
			configPath,
			servers,
			loadedServers,
		};
	}

	/** List resources from a connected MCP server. */
	async listResources(serverName: string): Promise<McpResourceListResult> {
		const client = this._clients.find(c => c.name === serverName);
		if (!client) throw new Error(`MCP server "${serverName}" not found`);
		const resources = client.listResources?.();
		if (!resources)
			throw new Error(`MCP server "${serverName}" does not support resources`);
		return resources;
	}

	/** Read a resource from a connected MCP server. */
	async readResource(
		serverName: string,
		uri: string,
	): Promise<McpResourceReadResult> {
		const client = this._clients.find(c => c.name === serverName);
		if (!client) throw new Error(`MCP server "${serverName}" not found`);
		const read = client.readResource?.(uri);
		if (!read)
			throw new Error(`MCP server "${serverName}" does not support resources`);
		return read;
	}
}
