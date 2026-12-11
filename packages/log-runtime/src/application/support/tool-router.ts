import type { TaskStore } from "../../features/tasks/state.ts";
import { bash, createBashTool } from "../../tools/bash.ts";
import { McpToolDiscovery } from "./mcp-tool-discovery.ts";
/**
 * Owns the session's tool registry and tool-provided prompt context.
 * The bridge consumes this state but remains responsible for assembling the
 * complete system prompt.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Tool } from "@logician/log-core";
import type { RuntimeEvent } from "@logician/log-core/events";
import type { KernelManager } from "../../features/eval/kernel-manager.ts";
import { HubProcessManager } from "../../features/hub/process-manager.ts";
import type { LspClientPool } from "../../features/lsp/lsp-client-pool.ts";
import {
	McpServerRegistry,
	type McpSnapshotResult,
	type McpToggleResult,
	setMcpRegistryInstance,
} from "../../features/mcp/mcp-server-registry.ts";
import type { MemoriamGateway } from "../../features/memoriam/memoriam-gateway.ts";
import { createRetainTool } from "../../features/memoriam/retain-tool.ts";
import type { Prompt } from "../../features/prompts/loader.ts";
import type { Skill } from "../../features/skills/loader.ts";
import { createReadSkillTool } from "../../features/skills/read-skill-tool.ts";
import {
	type ArtifactManager,
	createSessionArtifactManager,
} from "../../resources/artifact-manager.ts";
import { createInternalUrlRouter } from "../../resources/default-router.ts";
import type {
	ProtocolHandler,
	ResolveContext,
	UrlCompletion,
} from "../../resources/types.ts";
import {
	createDefaultTools,
	type DefaultToolsOptions,
	filterCoreTools,
} from "../../tools/default-tools.ts";
import { graphician } from "../../tools/graphician.ts";
import { createReadTool, read } from "../../tools/read-file.ts";
import { isFffGrepTool } from "../../tools/registry.ts";
import {
	assertSandboxProfile,
	createSandboxTool,
	type SandboxProfile,
	sandbox,
} from "../../tools/sandbox.ts";
import { createGrepTool, grep } from "../../tools/search.ts";
import { createWriteTool, write } from "../../tools/write-file.ts";
import { resolveWebSearchConfig } from "../environment.ts";
import { ResourceCatalog } from "../resources/resource-catalog.ts";
export interface ToolRouterDeps {
	cwd: string;
	sessionId: string;
	/** Current conversation identity for tools that outlive a session switch. */
	currentSessionId?: () => string;
	projectTrusted: boolean;
	tools?: Tool[];
	extraTools?: Tool[];
	webSearch?: Partial<{ baseUrl: string; maxResults: number }>;
	graphicianEnabled?: boolean;
	fffgrepEnabled?: boolean;
	emit: (event: RuntimeEvent) => void;
	/** Add a tool to the live default set (propagates into the harness configuration). */
	onToolAdded: (tool: Tool) => void;
	/** MCP/skills context changed (even with no new tools) — bridge should rebuild the system prompt. */
	onContextChanged: () => void;
	/**
	 * Start MCP discovery in the background the moment this router is
	 * constructed, instead of waiting for the first caller that needs it.
	 * Defaults to true for real sessions — this is a construction-time
	 * side-effect switch only. Set false to keep construction free of network/
	 * subprocess side effects — tests that stub `mcpRegistry` or
	 * `loadMcpToolsOnce()` after construction need this, since otherwise the
	 * real load can already be in flight (and win the memoized promise) by
	 * the time the stub is installed.
	 */
	autoStartMcp?: boolean;
	/** Pre-constructed kernel manager for eval/workpool tools. */
	kernelManager?: KernelManager;
	completionConfig?: DefaultToolsOptions["completionConfig"];
	/** Pre-constructed LSP client pool for language server queries. */
	lspPool?: LspClientPool;
	/** Whether the `todo` tool is included (default: true). */
	todoEnabled?: boolean;
	taskStore?: TaskStore | undefined;
	/** Memoriam gateway; when enabled, adds the `retain` tool. */
	memoriam?: MemoriamGateway;
}

/** Snapshot of MCP/skill state as reported by getState()/init(). */
export interface ToolRouterStatus {
	mcpServerCount: number;
	mcpToolCount: number;
	mcpErrors: string[];
	mcpLoaded: boolean;
	mcpLoading: boolean;
	skillsInjected: boolean;
	skillsVisible: boolean;
	loadedSkills: Skill[];
	enabledPluginRoots: Array<{ name: string; installPath: string }>;
}

export class ToolRouter {
	private readonly cwd: string;
	private readonly projectTrusted: boolean;
	private readonly emit: (event: RuntimeEvent) => void;
	private readonly onToolAdded: (tool: Tool) => void;
	private readonly onContextChanged: () => void;

	private defaultTools: Tool[];
	private readonly hubManager: HubProcessManager | undefined;
	private sandboxMode: SandboxProfile = "code";
	private readonly resourceRouter: ReturnType<typeof createInternalUrlRouter>;
	private artifactManager: ArtifactManager;
	private artifactSessionId: string;
	get artifacts(): ArtifactManager {
		const sessionId = this.currentSessionId();
		if (sessionId !== this.artifactSessionId) {
			this.artifactManager = createSessionArtifactManager({
				cwd: this.cwd,
				sessionId,
			});
			this.artifactSessionId = sessionId;
		}
		return this.artifactManager;
	}
	private readonly mcpRegistry = new McpServerRegistry();
	private readonly mcpDiscovery: McpToolDiscovery;
	private disposed = false;
	private disabledFffTools: Tool[] = [];
	private fffgrepEnabled: boolean;
	/** Absent when the caller supplied its own tool set. */
	private readonly memoriam: MemoriamGateway | undefined;
	private readonly currentSessionId: () => string;

	private readonly catalog: ResourceCatalog;

	private static readonly SANDBOX_CYCLE: SandboxProfile[] = [
		"none",
		"code",
		"full",
	];

	constructor(deps: ToolRouterDeps) {
		this.cwd = deps.cwd;
		this.artifactSessionId = deps.sessionId;
		this.artifactManager = createSessionArtifactManager({
			cwd: deps.cwd,
			sessionId: deps.sessionId,
		});
		this.resourceRouter = createInternalUrlRouter([], () => this.artifacts);
		this.currentSessionId = deps.currentSessionId ?? (() => deps.sessionId);
		this.memoriam = deps.tools?.length ? undefined : deps.memoriam;
		setMcpRegistryInstance(this.mcpRegistry);
		this.projectTrusted = deps.projectTrusted;
		this.emit = deps.emit;
		this.onToolAdded = deps.onToolAdded;
		this.onContextChanged = deps.onContextChanged;
		this.catalog = new ResourceCatalog({
			cwd: this.cwd,
			trusted: this.projectTrusted,
			emit: this.emit,
			changed: () => {
				const readSkill = createReadSkillTool(() => this.catalog.skills);
				if (readSkill) this.addTool(readSkill);
				this.onContextChanged();
			},
		});
		this.fffgrepEnabled = deps.fffgrepEnabled !== false;
		const defaultWebSearch = resolveWebSearchConfig();
		const webSearch = {
			baseUrl: deps.webSearch?.baseUrl || defaultWebSearch.baseUrl,
			maxResults: deps.webSearch?.maxResults ?? defaultWebSearch.maxResults,
		};
		this.hubManager = deps.tools?.length
			? undefined
			: new HubProcessManager({
					stateDir: mkdtempSync(join(tmpdir(), "logician-hub-runtime-")),
				});
		this.defaultTools = deps.tools?.length
			? deps.tools
			: createDefaultTools({
					webSearch,
					graphicianEnabled: deps.graphicianEnabled,
					resourceRouter: this.resourceRouter,
					artifacts: () => this.artifacts,
					kernelManager: deps.kernelManager,
					completionConfig: deps.completionConfig,
					hubManager: this.hubManager,
					todoEnabled: deps.todoEnabled,
					taskStore: deps.taskStore,
					memoriam: deps.memoriam,
					sessionId: this.currentSessionId,
					getTools: () => this.defaultTools,
				});
		if (deps.extraTools?.length) {
			this.defaultTools = [
				...this.defaultTools,
				...deps.extraTools.filter(
					tool =>
						!this.defaultTools.some(existing => existing.name === tool.name),
				),
			];
		}
		if (!this.fffgrepEnabled) {
			this.disabledFffTools = this.defaultTools.filter(isFffGrepTool);
			this.defaultTools = this.defaultTools.filter(
				tool => !isFffGrepTool(tool),
			);
		}

		// Bind only our built-ins; preserve explicitly supplied custom read/write/grep tools.
		this.defaultTools = this.defaultTools.map(tool =>
			tool === bash
				? createBashTool(() => this.artifacts)
				: tool === read
					? createReadTool(this.resourceRouter)
					: tool === write
						? createWriteTool(this.resourceRouter)
						: tool === sandbox
							? createSandboxTool(() => this.sandboxMode)
							: tool === grep
								? createGrepTool(this.resourceRouter)
								: tool,
		);
		this.mcpDiscovery = new McpToolDiscovery({
			cwd: this.cwd,
			registry: () => this.mcpRegistry,
			toolNames: () => this.defaultTools.map(tool => tool.name),
			addTool: tool => this.addTool(tool),
			contextChanged: () => this.onContextChanged(),
			emit: event => this.emit(event),
			isDisposed: () => this.disposed,
		});

		// Fire-and-forget: start MCP connections as soon as Logician opens,
		// without blocking the first turn. Opt out (autoStartMcp: false) to keep construction
		// free of side effects — see ToolRouterDeps.
		if (deps.autoStartMcp !== false)
			void this.loadMcpToolsOnce().catch(error => {
				if (this.disposed) return;
				this.emit({
					type: "notice",
					label: "MCP",
					level: "warn",
					text: `MCP discovery failed: ${error instanceof Error ? error.message : String(error)}`,
				});
			});
	}

	// ── Default tools ────────────────────────────────────────────────────

	getDefaultTools(): Tool[] {
		// Keep execution targets registered; defer optional schemas until discovery.
		return this.defaultTools.map(tool =>
			!filterCoreTools([tool]).length && tool.deferred === undefined
				? { ...tool, deferred: true }
				: tool,
		);
	}

	/** Register a session-owned internal URL handler (e.g. cfg://). */
	registerResourceHandler(handler: ProtocolHandler): void {
		this.resourceRouter.register(handler);
	}

	// ── Internal URL completion ─────────────────────────────────────────

	/** Schemes whose resource handler supports host/path autocomplete. */
	internalUrlCompletionSchemes(): string[] {
		return this.resourceRouter.completionSchemes();
	}

	/**
	 * Candidates for a `scheme://<query>` token, delegated to the resource
	 * router's handler. Returns null when the scheme has no completions.
	 */
	async completeInternalUrl(
		scheme: string,
		query: string,
		context?: ResolveContext,
	): Promise<UrlCompletion[] | null> {
		return this.resourceRouter.complete(scheme, query, context);
	}

	setGraphicianEnabled(enabled: boolean): void {
		const hasGraphician = this.defaultTools.some(
			tool => tool.name === graphician.name,
		);
		if (enabled === hasGraphician) return;
		this.defaultTools = enabled
			? [graphician, ...this.defaultTools]
			: this.defaultTools.filter(tool => tool.name !== graphician.name);
		this.onContextChanged();
	}

	setMemoriamEnabled(enabled: boolean): void {
		if (!this.memoriam) return;
		const hasRetain = this.defaultTools.some(tool => tool.name === "retain");
		if (enabled === hasRetain) return;
		this.defaultTools = enabled
			? [
					...this.defaultTools,
					createRetainTool({
						gateway: this.memoriam,
						sessionId: this.currentSessionId,
					}),
				]
			: this.defaultTools.filter(tool => tool.name !== "retain");
		this.onContextChanged();
	}

	setFffgrepEnabled(enabled: boolean): void {
		if (enabled === this.fffgrepEnabled) return;
		this.fffgrepEnabled = enabled;
		if (enabled) {
			if (!this.disabledFffTools.length) return;
			this.defaultTools = [...this.defaultTools, ...this.disabledFffTools];
			this.disabledFffTools = [];
		} else {
			const fffTools = this.defaultTools.filter(isFffGrepTool);
			if (!fffTools.length) return;
			this.disabledFffTools = fffTools;
			this.defaultTools = this.defaultTools.filter(
				tool => !fffTools.some(fff => fff.name === tool.name),
			);
		}
		this.onContextChanged();
	}

	/** Append a tool to the router's own set and notify the bridge to propagate it into config/harness/system prompt. */
	private addTool(tool: Tool): void {
		if (this.defaultTools.some(t => t.name === tool.name)) return;
		if (!this.fffgrepEnabled && isFffGrepTool(tool)) {
			this.disabledFffTools = [...this.disabledFffTools, tool];
			return;
		}
		this.defaultTools = [...this.defaultTools, tool];
		this.onToolAdded(tool);
	}

	// ── MCP ──────────────────────────────────────────────────────────────

	hasMcpLoadStarted(): boolean {
		return this.mcpDiscovery.attempted;
	}

	isMcpLoaded(): boolean {
		return this.mcpDiscovery.loaded;
	}

	isMcpLoading(): boolean {
		return this.mcpDiscovery.loading;
	}

	getMcpServerCount(): number {
		return this.mcpDiscovery.serverCount;
	}

	getMcpToolCount(): number {
		return this.defaultTools.filter(tool => tool.origin?.kind === "mcp").length;
	}

	getMcpErrors(): string[] {
		return this.mcpDiscovery.errors;
	}

	getMcpSystemContext(): string {
		return this.mcpDiscovery.context;
	}

	loadMcpToolsOnce(): Promise<void> {
		return this.mcpDiscovery.load();
	}

	async getMcpSnapshot(): Promise<McpSnapshotResult> {
		return this.mcpRegistry.getSnapshot(this.cwd);
	}

	async setMcpServerEnabled(
		serverName: string,
		enabled: boolean,
	): Promise<McpToggleResult> {
		return this.mcpRegistry.setServerEnabled(serverName, enabled, this.cwd);
	}

	async close(): Promise<void> {
		this.disposed = true;
		this.catalog.reset();
		const results = await Promise.allSettled([
			this.closeMcp(),
			this.hubManager?.close(),
		]);
		const failures = results.filter(result => result.status === "rejected");
		if (failures.length === 1) throw failures[0].reason;
		if (failures.length > 1)
			throw new AggregateError(
				failures.map(result => result.reason),
				"Tool resources failed to close",
			);
	}

	async closeMcp(): Promise<void> {
		await this.mcpDiscovery.close();
	}

	// ── Sandbox mode ─────────────────────────────────────────────────────
	// Default profile applied by the sandbox tool when a call omits one.
	// Cycled by the UI (Ctrl+K); "none" is exposed to the user as "off".

	getSandboxMode(): SandboxProfile {
		return this.sandboxMode;
	}

	setSandboxMode(mode: SandboxProfile): void {
		assertSandboxProfile(mode);
		this.sandboxMode = mode;
		this.emit({
			type: "notice",
			level: "info",
			label: "Sandbox",
			text: `Sandbox command/device profile: ${mode === "none" ? "off (host execution)" : mode}. Ordinary tools use their own execution policies.`,
		});
	}

	cycleSandboxMode(): SandboxProfile {
		const cycle = ToolRouter.SANDBOX_CYCLE;
		const currentIndex = cycle.indexOf(this.getSandboxMode());
		const next = cycle[(currentIndex + 1) % cycle.length];
		this.setSandboxMode(next);
		return next;
	}

	// ── Skills ───────────────────────────────────────────────────────────

	isSkillsInjected(): boolean {
		return this.catalog.skillsReady;
	}

	getSkillsContext(): string | null {
		return this.catalog.context;
	}

	getLoadedSkills(): Skill[] {
		return this.catalog.skills;
	}

	getEnabledPluginRoots(): Array<{ name: string; installPath: string }> {
		return this.catalog.pluginRoots;
	}

	injectSkillsFromPlugins(): Promise<void> {
		if (this.disposed) return Promise.resolve();
		return this.catalog.ensureSkills();
	}
	resetSkillsAndPrompts(): void {
		this.catalog.reset();
	}
	resetInjectedContext(): void {
		this.catalog.reset(false);
	}
	getLoadedPrompts(): Prompt[] {
		return this.catalog.prompts;
	}
	injectPrompts(): Promise<void> {
		if (this.disposed) return Promise.resolve();
		return this.catalog.ensurePrompts();
	}

	// ── Status snapshot (getState()/init()) ─────────────────────────────

	getStatus(): ToolRouterStatus {
		return {
			mcpServerCount: this.mcpDiscovery.serverCount,
			mcpToolCount: this.getMcpToolCount(),
			mcpErrors: this.mcpDiscovery.errors,
			mcpLoaded: this.mcpDiscovery.loaded,
			mcpLoading: this.isMcpLoading(),
			skillsInjected: this.catalog.skillsReady,
			skillsVisible: !!this.catalog.context,
			loadedSkills: this.catalog.skills,
			enabledPluginRoots: this.catalog.pluginRoots,
		};
	}
}
