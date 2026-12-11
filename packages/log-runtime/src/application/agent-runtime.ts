import path from "node:path";
import { GoalStore } from "../features/commands/goal-store.ts";
import { GoalController } from "./goals/goal-controller.ts";
import { evaluateGoalEvidence } from "./goals/goal-evaluator.ts";
/** Coordinates one interactive agent session and its runtime integrations. */

import type {
	AbortResult,
	AgentConfig,
	Message,
	QueueMode,
	SessionStore,
	Tool,
} from "@logician/log-core";
import { OpenAIBackend, type ToolRegistry } from "@logician/log-core";
import type { RuntimeEvent } from "@logician/log-core/events";
import type { PermissionMode } from "@logician/log-core/permissions";
import type { AgentSession } from "@logician/log-core/session";
import {
	configurePluginRuntimeEnv,
	type PluginCommandResult,
} from "../adapters/claude-code/runtime.ts";
import {
	contextSources,
	inspectContext,
	measureInspectionTokens,
} from "../context/context-inspector.ts";
import { buildDefaultSystemPrompt } from "../context/system-prompt.ts";
import { RuntimeEventBus } from "../events/runtime-event-bus.ts";
import { executionCommand } from "../features/commands/execution-command.ts";

import type { ExtensionRegistry } from "../features/extensions/extensions.ts";
import type { InteractionGateway } from "../features/interactions/interaction-gateway.ts";
import { LegroomGateway } from "../features/legroom/legroom-gateway.ts";
import type { LspClientPool } from "../features/lsp/lsp-client-pool.ts";
import { createPostEditDiagnosticHooks } from "../features/lsp/post-edit-diagnostics.ts";
import type {
	McpSnapshotResult,
	McpToggleResult,
} from "../features/mcp/mcp-server-registry.ts";
import { MemoriamGateway } from "../features/memoriam/memoriam-gateway.ts";
import type { Prompt } from "../features/prompts/loader.ts";
import type { RepositoryMap } from "../features/repository-map/repository-map.ts";
import type { Skill } from "../features/skills/loader.ts";
import type { SandboxProfile } from "../tools/sandbox.ts";
import { DetachedProcessScope } from "../utilities/process-scope.ts";
import {
	createRuntimeContext,
	type RuntimeContext,
} from "./capability-context.ts";
import { CommandDispatcher } from "./commands/command-dispatcher.ts";
import { ProcessCommands } from "./commands/process-command.ts";
import { PythonCommands } from "./commands/python-command.ts";
import { SandboxCommand } from "./commands/sandbox-command.ts";
import { createAgentConfig } from "./configuration/agent-config-factory.ts";
import { ModelSelector } from "./configuration/model-selector.ts";
import { createRuntimeCfgHandler } from "./configuration/runtime-cfg.ts";
import { RuntimeConfiguration } from "./configuration/runtime-configuration.ts";
import type { RuntimeSettingsView } from "./configuration/settings-gateway.ts";
import { ConversationIdentity } from "./conversation/conversation-identity.ts";
import { ConversationSession } from "./conversation/conversation-session.ts";
import { SessionKernels } from "./conversation/session-kernels.ts";
import { AgentCoordinator } from "./delegation/agent-coordinator.ts";
import {
	buildPluginRuntimeEnv,
	resolveWebSearchConfig,
} from "./environment.ts";
import { RuntimeActivity } from "./events/runtime-activity.ts";
import {
	projectInitializationStatus,
	projectRuntimeStatus,
	runtimeToolNames,
} from "./events/runtime-status.ts";
import { PluginLifecycle } from "./lifecycle/plugin-lifecycle.ts";
import { RuntimeLifecycle } from "./lifecycle/runtime-lifecycle.ts";
import { RuntimeWork } from "./lifecycle/runtime-work.ts";
import { SessionRunner } from "./lifecycle/session-runner.ts";
import { TurnOrchestrator } from "./lifecycle/turn-orchestrator.ts";
import { RuntimeRules } from "./rules/runtime-rules.ts";
import { buildToolRegistry } from "./support/runtime-context.ts";
import { ToolRouter } from "./support/tool-router.ts";
import { RuntimeTasks } from "./tasks/runtime-tasks.ts";

export { findJbPrompt } from "./project-prompt.ts";

export type {
	AgentBridgeOptions,
	ErrorCallback,
	ProtocolCallback,
	RuntimeSettingsPatch,
} from "./types.ts";

import type { AgentBridgeOptions, RuntimeSettingsPatch } from "./types.ts";

// ── AgentRuntime ─────────────────────────────────────────────────────────────

export class AgentRuntime {
	private config: AgentConfig;
	private backend: OpenAIBackend;
	private readonly sessions: ConversationSession;
	private readonly commands: CommandDispatcher;
	private get session(): AgentSession | null {
		return this.sessions?.current ?? null;
	}
	readonly events: RuntimeEventBus;
	readonly models: ModelSelector;
	readonly goals: GoalController;
	private readonly sandboxCommands: SandboxCommand;
	private readonly processCommands: ProcessCommands;
	private readonly pythonCommands: PythonCommands;
	private readonly processScope = new DetachedProcessScope();
	private readonly turns: TurnOrchestrator;
	private readonly lifecycle: RuntimeLifecycle;
	private readonly work: RuntimeWork;

	private cwd: string;
	private readonly toolRouter: ToolRouter;
	private readonly kernelManager: SessionKernels;
	private baseSystemPrompt = "";
	private get _defaultTools(): Tool[] {
		return this.toolRouter.getDefaultTools();
	}
	private get _loadedSkills(): Skill[] {
		return this.toolRouter.getLoadedSkills();
	}
	private get _loadedPrompts(): Prompt[] {
		return this.toolRouter.getLoadedPrompts();
	}
	private get _enabledPluginRoots(): Array<{
		name: string;
		installPath: string;
	}> {
		return this.toolRouter.getEnabledPluginRoots();
	}

	async loadMcpToolsOnce(): Promise<void> {
		await this.toolRouter.loadMcpToolsOnce();
		this.plugins.refreshContext();
	}

	async injectSkillsFromPlugins(): Promise<void> {
		await this.toolRouter.injectSkillsFromPlugins();
		this.plugins.refreshContext();
	}

	async injectPrompts(): Promise<void> {
		await this.toolRouter.injectPrompts();
	}

	private readonly runtimeCtx: RuntimeContext;
	private get extensions(): ExtensionRegistry {
		return this.runtimeCtx.extensions;
	}

	private readonly identity: ConversationIdentity;
	private get sessionId(): string {
		return this.identity.id;
	}
	private get transcriptPath(): string {
		return this.identity.transcript;
	}
	private readonly plugins: PluginLifecycle;
	private readonly activity: RuntimeActivity;
	private configPath: string | null;
	private readonly runtimeConfiguration: RuntimeConfiguration;
	private get lsp(): LspClientPool {
		return this.runtimeCtx.lsp;
	}
	private readonly projectTrusted: boolean;
	private get interactions(): InteractionGateway {
		return this.runtimeCtx.interactions;
	}
	private agentCoordinator: AgentCoordinator | null = null;
	private readonly sessionRunner: SessionRunner;
	private readonly rules: RuntimeRules;
	private get ttsrCoordinator() {
		return this.rules.coordinator;
	}
	private get legroomEnabled(): boolean {
		return this.legroom.isEnabled();
	}
	private readonly legroom: LegroomGateway;

	#ttsrSubscribed = false;

	private readonly memoriam: MemoriamGateway;
	private get memoriamEnabled(): boolean {
		return this.memoriam.isEnabled();
	}

	private get repositoryMap(): RepositoryMap | undefined {
		return this.runtimeCtx.repositoryMap;
	}
	private readonly tasks: RuntimeTasks;
	readonly compactionSettings?: AgentBridgeOptions["compaction"];

	// ── EoH (Evolution of Heuristics) ─────────────────────────────────

	/** EoH command: /eoh <file.py> [generations] | stop | status | best | reset */
	eohCommand(raw: string): string {
		return this.agentCoordinator?.eohCommand(raw) ?? "";
	}

	constructor(
		opts: AgentBridgeOptions = {
			baseUrl: "http://localhost:8080",
			model: "",
		},
	) {
		this.events = new RuntimeEventBus({
			historyCapacity: opts.eventStream?.historyCapacity,
		});
		this.compactionSettings = { ...opts.compaction };
		this.cwd = opts.cwd || process.cwd();
		this.processCommands = new ProcessCommands(this.cwd);
		this.identity = new ConversationIdentity(
			`tui_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
			{
				cwd: this.cwd,
				config: () => this.config,
				sessions: () => this.sessions,
				events: () => this.events,
			},
		);
		this.kernelManager = new SessionKernels({ cwd: this.cwd }, this.sessionId);
		this.pythonCommands = new PythonCommands(this.kernelManager);
		this.projectTrusted = opts.projectTrusted === true;
		this.configPath = opts.configPath ?? null;
		configurePluginRuntimeEnv(buildPluginRuntimeEnv(opts));
		const postEditDiagnosticsEnabled = opts.postEditDiagnostics !== false;
		this.legroom = new LegroomGateway(opts.legroom ?? {});
		this.memoriam = new MemoriamGateway(opts.memoriam ?? {});

		this.runtimeCtx = createRuntimeContext({
			opts,
			cwd: this.cwd,
			sessionId: this.sessionId,
			projectTrusted: this.projectTrusted,
			emit: event => this.emit(event),
		});
		// Extension loading is a real side effect (reads disk, may run init
		// hooks) — kept as an explicit statement rather than folded into
		// register(), which the context treats as pure construction.
		void this.extensions.initialize();

		const defaultWebSearch = resolveWebSearchConfig();
		const webSearch = {
			baseUrl: opts.webSearch?.baseUrl || defaultWebSearch.baseUrl,
			maxResults: opts.webSearch?.maxResults ?? defaultWebSearch.maxResults,
		};
		const extraTools = opts.extraTools?.length
			? [...opts.extraTools]
			: undefined;
		this.tasks = new RuntimeTasks(
			{
				getActiveToolNames: () => this.config?.tools?.map(t => t.name) ?? [],
				getMutatingToolNames: () =>
					this.config?.tools
						?.filter(t =>
							["bash", "edit", "write", "ast_edit"].includes(t.name ?? ""),
						)
						.map(t => t.name ?? "") ?? [],
				getCurrentPromptText: () => {
					const msgs = this.session?.messages ?? [];
					const userMsg = [...msgs].reverse().find(m => m.role === "user");
					return typeof userMsg?.content === "string"
						? userMsg.content
						: undefined;
				},
				isFirstTurn: () => {
					const msgs = this.session?.messages ?? [];
					return (
						msgs.filter(m => m.role === "user" || m.role === "assistant")
							.length <= 1
					);
				},
				isPlanMode: () => false,
				modelSupportsToolChoice: () => true,
				steer: text => this.sessions.queues.steer(text),
			},
			event => this.emit(event),
		);

		this.toolRouter = new ToolRouter({
			cwd: this.cwd,
			sessionId: this.sessionId,
			currentSessionId: () => this.sessionId,
			projectTrusted: this.projectTrusted,
			tools: opts.tools,
			extraTools,
			webSearch,
			graphicianEnabled: opts.graphicianEnabled,
			fffgrepEnabled: opts.fffgrepEnabled,
			autoStartMcp: false,
			kernelManager: this.kernelManager,
			completionConfig: () => this.config,
			emit: event => this.emit(event),
			todoEnabled: opts.todoEnabled,
			taskStore: this.tasks.store,
			memoriam: this.memoriam,
			onToolAdded: _tool => {
				if (!this.config) return;
				this.config.tools = this.toolRouter.getDefaultTools();
				this.session?.configure({ tools: this.config.tools });
			},
			onContextChanged: () => {
				if (this.baseSystemPrompt) this.plugins?.refreshContext();
			},
		});
		if (opts.interactive !== false) {
			this.toolRouter.registerResourceHandler(
				createRuntimeCfgHandler({
					cwd: this.cwd,
					trusted: this.projectTrusted,
					applyLive: patch => this.updateSettings(patch),
					liveValues: () => {
						const settings = this.getSettingsData();
						return {
							...settings,
							"compaction.enabled": settings.proactiveCompactionEnabled,
							"legroom.mode": settings.legroomEnabled ? "sdk" : "off",
							"memoriam.mode": settings.memoriamEnabled ? "sdk" : "off",
							steeringInterrupt: this.getSteeringInterrupt(),
							reasoner: this.getReasonerStatus(),
						};
					},
					requestQuestion: (context, signal) =>
						this.interactions.requestQuestion(context, signal),
				}),
			);
		}
		this.baseSystemPrompt = buildDefaultSystemPrompt(
			this.cwd,
			this._defaultTools,
			{ loadProjectContext: this.projectTrusted },
		);
		this.backend = new OpenAIBackend({
			baseUrl: opts.baseUrl,
			model: opts.model,
			chatTemplate: opts.chatTemplate,
			thinkingFormat: opts.thinkingFormat,
		});
		if (opts.thinkingLevel) {
			this.backend.setDefaultThinkingLevel(opts.thinkingLevel);
		}

		this.rules = new RuntimeRules({
			cwd: this.cwd,
			trusted: this.projectTrusted,
			settings: opts.ttsr,
			coordinator: {
				// Replace the in-flight provider call with the rule as the next
				// turn; the runner auto-continues with it. Outside a turn there is
				// no stream to replace, so fall back to a follow-up.
				interrupt: text => {
					try {
						this.sessions.queues.steerNow(text);
					} catch {
						this.sessions.queues.followUp(text);
					}
				},
				followUp: message => this.sessions.queues.followUp(message),
				emit: event => this.emit(event),
				judge: async ({ system, user, signal }) => {
					const response = await this.backend.generate(
						[
							{ role: "system", content: system },
							{ role: "user", content: user },
						],
						{ temperature: 0, maxTokens: 1024, thinkingLevel: "off", signal },
					);
					return response.content ?? "";
				},
				onJudgeError: error =>
					this.events.reportError(
						error instanceof Error ? error : new Error(String(error)),
						{ component: "ttsr", operation: "judge", recoverable: true },
					),
			},
			reportDiscoveryError: error =>
				this.events.reportError(
					error instanceof Error ? error : new Error(String(error)),
					{ component: "ttsr", operation: "discover-rules", recoverable: true },
				),
			changed: () => this.plugins?.refreshContext(),
		});
		this.toolRouter.registerResourceHandler(this.rules.protocol);

		this.config = createAgentConfig({
			artifacts: () => this.toolRouter.artifacts,
			bridge: opts,
			cwd: this.cwd,
			sessionId: this.sessionId,
			transcriptPath: this.transcriptPath,
			systemPrompt: this.baseSystemPrompt,
			tools: this._defaultTools,
			webSearch,
			permissions: this.interactions.permissions,
			hooks: this.rules.createHooks(
				this.tasks.createHooks(
					this.buildMemoriamHooks(
						this.buildLegroomHooks(
							createPostEditDiagnosticHooks(
								this.cwd,
								() => this.runtimeConfiguration.postEditDiagnostics,
								opts.lsp?.enabled === false ? undefined : this.lsp,
								{
									allowedPaths: opts.allowedPaths,
									allowAllPaths: opts.allowAllPaths,
								},
							),
						),
					),
				),
			),
			onPermissionRequest: (ctx, signal) =>
				this.interactions.requestPermission(ctx, signal),
			onTurnEnd: turnId => this.emit({ type: "turn_end", turnId }),
			onQuestionRequest: (ctx, signal) =>
				this.interactions.requestQuestion(ctx, signal),
			onEvent: event => this.activity.handle(event),
		});
		this.activity = new RuntimeActivity({
			emit: event => this.emit(event),
			runPhase: () => this.session?.phase,
		});
		this.sessions = new ConversationSession(
			{
				config: () => this.config,
				backend: this.backend,
				extensions: () => this.extensions,
				emit: event => this.emit(event),
				contextChanged: () => this.publishContextUsage(),
				contextCompacted: tokens => {
					this.activity.setContext(tokens);
				},
				compaction: this.compactionSettings,
				taskLedger: this.tasks.ledger,
				ensurePluginsStarted: source => this.plugins.ensureStarted(source),
				// RuntimeRules handles matching through runtime events and hooks.
				ttsrManager: null,
			},
			this.sessionId,
		);
		if (!this.#ttsrSubscribed) {
			this.events.subscribe(notification => {
				const event = notification.event;
				// Reset buffer on turn start
				if (event.type === "turn_start") {
					this.ttsrCoordinator.reset();
				}
				// Increment message count at turn end
				if (event.type === "turn_end") {
					this.ttsrCoordinator.incrementMessageCount();
				}
				// Process all other events for TTSR matching
				this.ttsrCoordinator.processEvent(event);
			});
			this.#ttsrSubscribed = true;
		}

		this.commands = new CommandDispatcher({
			session: () => this.session,
			skills: () => this._loadedSkills,
			prompts: () => this._loadedPrompts,
			sendMessage: message => this.sendMessage(message),
			reload: () => this.reload(),
			goalCommand: input => this.goals.command(input),
			sandboxCommand: input =>
				this.processScope.run(() => this.sandboxCommands.command(input)),
			autoCommand: async input => {
				const result = executionCommand(
					input.replace(/^\/auto(?:\s+|$)/i, ""),
					this.config.executionProfile ?? "minimal",
					this.config.maxIterations ?? 30,
				);
				if (result.profile)
					this.updateSettings({ executionProfile: result.profile });
				this.emit({
					type: "notice",
					label: "Execution",
					level: "info",
					text: result.text,
				});
			},
			emit: event => this.emit(event),
			reportError: error => this.events.notifyError(error),
		});
		this.models = new ModelSelector(
			() => this.config,
			() => this.session,
		);

		// Create agent coordinator for reasoner, EoH, and subagents
		this.agentCoordinator = new AgentCoordinator(
			{
				emit: event => this.emit(event),
				getBackend: () => this.backend,
				getConfig: () => this.config,
				getBaseUrl: () => this.config.baseUrl,
				getCurrentModel: () => this.models.current(),
				cwd: this.cwd,
				projectTrusted: this.projectTrusted,
				maxParallelAgents: opts.maxParallelAgents,
				getEnabledPluginRoots: () => this._enabledPluginRoots,
				getDefaultTools: () => this._defaultTools,
				ensureSession: () => this.ensureSession(),
				reportError: error =>
					this.events.reportError(error, {
						component: "agent-coordinator",
						operation: "capability-run",
						recoverable: true,
					}),
			},
			opts.reasoner,
			opts.reasonerConfig,
		);
		this.runtimeConfiguration = new RuntimeConfiguration({
			config: this.config,
			backend: this.backend,
			session: () => this.session,
			sessionId: () => this.sessionId,
			tools: this.toolRouter,
			interactions: this.interactions,
			legroom: this.legroom,
			memoriam: this.memoriam,
			defaultTools: () => this._defaultTools,
			setReasoner: id => this.agentCoordinator?.setReasonerId(id),
			emit: event => this.emit(event),
			postEditDiagnostics: postEditDiagnosticsEnabled,
			compaction: this.compactionSettings,
		});
		this.plugins = new PluginLifecycle({
			config: () => this.config,
			baseSystemPrompt: () => this.baseSystemPrompt,
			sessionId: () => this.sessionId,
			tools: this.toolRouter,
			injectSubagents: async signal => {
				await this.agentCoordinator?.injectSubagents(signal);
			},
		});

		this.sessionRunner = new SessionRunner({
			callbacks: {
				emit: event => this.emit(event),
				reportError: (error, context) =>
					this.events.reportError(error, context),
				getSession: () => this.session,
				ensureSession: () => this.ensureSession(),
				getSessionId: () => this.sessionId,
				getSystemPrompt: () => this.config.systemPrompt,
				getSkills: () => this._loadedSkills,
				renderRepositoryContext: message => this.repositoryMap?.render(message),
				publishUsage: () => this.publishContextUsage(),
			},
			events: this.events,
			backend: this.backend,
			getAgentCoordinator: () => this.agentCoordinator,
			getRepositoryMap: () => this.repositoryMap,
		});
		this.turns = new TurnOrchestrator({
			extensionsReady: () => this.extensions.getLoadPromise(),
			hasSession: () => this.session !== null,
			steer: message => this.sessions.queues.steer(message),
			emit: event => this.emit(event),
			ensureStartup: async () => {
				if (await this.rules.waitReady()) await this.plugins.ensureStarted();
			},
			isMcpLoaded: () => this.toolRouter.isMcpLoaded(),
			loadMcp: () => this.toolRouter.loadMcpToolsOnce(),
			reportMcpError: error =>
				this.events.reportError(error, {
					component: "mcp",
					operation: "background-discovery",
					recoverable: true,
				}),
			runTurn: (message, signal) =>
				this.processScope.run(() => this.sessionRunner.submit(message, signal)),
		});
		this.sandboxCommands = new SandboxCommand({
			cwd: this.cwd,
			getProfile: () => this.toolRouter.getSandboxMode(),
			setProfile: mode => this.toolRouter.setSandboxMode(mode),
			emit: event => this.emit(event),
		});
		this.goals = new GoalController({
			sessionId: this.sessionId,
			store: new GoalStore(path.join(this.cwd, ".logician", "goals")),
			messages: () => this.getMessages(),
			waitForIdle: signal => this.turns.waitForIdle(signal),
			runTurn: async (message, signal) => {
				await this.processScope.run(() => this.turns.submit(message, signal));
				return this.session?.runtimeState?.outcome;
			},
			evaluate: (condition, evidence, signal) =>
				evaluateGoalEvidence(this.backend, condition, evidence, signal),
			emit: event => this.emit(event),
		});

		this.work = new RuntimeWork(
			[
				this.turns,
				this.sandboxCommands,
				this.processCommands,
				this.pythonCommands,
				this.agentCoordinator,
				{
					isActive: () => this.goals.isRunning(),
					closeAdmission: () => this.goals.closeAdmission(),
					cancel: () => {
						this.goals.pause("Interrupted. Use /goal resume to continue.");
						return this.goals.wait();
					},
				},
				{ closeAdmission: () => this.rules.close() },
			],
			() => this.sessions.abort(),
		);

		this.lifecycle = new RuntimeLifecycle({
			cancel: () => this.cancel(),
			resetTurns: () => {
				this.ttsrCoordinator.newSession();
				this.turns.reset();
			},
			dropSession: () => this.sessions.drop(),
			clearSession: () => this.sessions.clearAndDrop(),
			resetIdentity: () => this.identity.reset(),
			endPluginSession: reason => this.plugins.endSession(reason),
			resetPlugin: options => this.plugins.reset(options),
			refreshPluginContext: () => this.plugins.refreshContext(),
			resetInjectedContext: () => this.toolRouter.resetInjectedContext(),
			resetDiscoveredResources: () => this.toolRouter.resetSkillsAndPrompts(),
			injectSkills: () => this.injectSkillsFromPlugins(),
			injectPrompts: () => this.injectPrompts(),
			reloadExtensions: () => this.extensions.reload(),
			reportExtensionError: error =>
				this.events.reportError(error, {
					component: "extensions",
					operation: "reload",
					recoverable: true,
				}),
			extensionsReady: () => this.extensions.getLoadPromise(),
			ensurePluginsStarted: async () => {
				if (await this.rules.waitReady()) await this.plugins.ensureStarted();
			},
			ensureSession: () => {
				this.ensureSession();
			},
			loadMcp: () => this.loadMcpToolsOnce(),
			reportMcpError: error =>
				this.events.reportError(error, {
					component: "mcp",
					operation: "reload-tools",
					recoverable: true,
				}),
			closeResources: [
				() => this.lsp.close(),
				() => this.legroom.close(),
				() => this.memoriam.close(),
				() => this.processScope.close(),
				() => this.toolRouter.close(),
				() => this.goals.flush(),
				() => this.kernelManager.stop(),
			],
			resetActivity: () => this.activity.reset(),
			publishUsage: () => this.publishContextUsage(),
			emitTurnEnd: turnId => {
				this.ttsrCoordinator.incrementMessageCount();
				this.emit({ type: "turn_end", turnId });
			},
		});
	}

	private buildLegroomHooks(
		existingHooks: AgentConfig["hooks"],
	): AgentConfig["hooks"] {
		return this.legroom.createHooks(existingHooks);
	}

	/** Build Memoriam hooks by delegating to the MemoriamGateway. */
	private buildMemoriamHooks(
		existingHooks: AgentConfig["hooks"],
	): AgentConfig["hooks"] {
		return this.memoriam.createHooks(existingHooks);
	}

	// ── Event registration ─────────────────────────────────────────────────

	private emit(event: RuntimeEvent): void {
		this.events.emit(event);
	}

	// ── High-level commands ──────────────────────────────────────────────

	async sendMessage(message: string): Promise<void> {
		return this.processScope.run(() => this.turns.submit(message));
	}

	// Lazily build the singleton harness and wire its UI callbacks.
	private ensureSession(): AgentSession {
		return this.sessions.ensure();
	}

	/**
	 * Replace the harness conversation with restored session history (resume /
	 * session switch), so the model continues with the restored context instead
	 * of starting cold. Pass [] to clear (new session). No-op while a turn is
	 * running (the harness rejects structural ops mid-turn).
	 */
	restoreHistory(messages: Message[]): boolean {
		return this.sessions.restoreHistory(messages);
	}

	// ── Queue operations (delegated to AgentSession) ─────────────────

	steer(message: string): void {
		this.sessions.queues.steer(message);
	}

	/** Queue steering for after the current turn (never interrupts). */
	steerQueue(message: string): void {
		this.sessions.queues.steerQueue(message);
	}

	/** Immediately interrupt and apply steering (always forces abort). */
	steerNow(message: string): void {
		this.sessions.queues.steerNow(message);
	}

	followUp(message: string): void {
		this.sessions.queues.followUp(message);
	}

	nextTurn(message: string): void {
		this.sessions.queues.nextTurn(message);
	}

	setSteeringMode(mode: QueueMode): void {
		this.sessions.queues.setSteeringMode(mode);
	}

	getSteeringInterrupt(): boolean {
		return this.config.steeringInterrupt === true;
	}

	/** Return config snapshot for external LLM calls (goal evaluator, etc.). */
	getConfig(): {
		baseUrl: string;
		model: string;
		rtkProxyEnabled?: boolean;
		graphicianEnabled?: boolean;
		fffgrepEnabled?: boolean;
		legroomEnabled?: boolean;
		memoriamEnabled?: boolean;
	} {
		return {
			baseUrl: this.config.baseUrl,
			model: this.config.model,
			rtkProxyEnabled: this.config.rtkProxyEnabled,
			graphicianEnabled: this.config.graphicianEnabled,
			fffgrepEnabled: this.config.fffgrepEnabled,
			legroomEnabled: this.legroomEnabled,
			memoriamEnabled: this.memoriamEnabled,
		};
	}

	setFollowUpMode(mode: QueueMode): void {
		this.sessions.queues.setFollowUpMode(mode);
	}

	getSteeringMessages(): string[] {
		return this.sessions.queues.snapshot().steering;
	}

	flushSteeringNow(): number {
		return this.sessions.queues.flushSteeringNow();
	}

	getFollowUpMessages(): string[] {
		return this.sessions.queues.snapshot().followUp;
	}

	getNextTurnMessages(): string[] {
		return this.sessions.queues.snapshot().nextTurn;
	}

	clearQueue(): {
		steering: string[];
		followUp: string[];
		nextTurn: string[];
	} {
		return this.sessions.queues.clear();
	}

	dropQueuedMessage(displayIndex: number): string | undefined {
		return this.sessions.queues.drop(displayIndex);
	}

	/** Abort: clear steering/follow-up queues (preserves nextTurn). */
	async abort(): Promise<AbortResult | null> {
		// Drop TTSR state tied to the aborted step (per-tool reminders).
		this.ttsrCoordinator.incrementRetryToken();
		// harness.abort() clears steering/follow-up and emits onQueueChange.
		return this.sessions.abort();
	}

	/** Execute a slash command (sends as chat message to the agent). */
	sendSlash(raw: string): void {
		this.processScope.run(() => this.commands.dispatchSlash(raw));
	}

	// ── Reload ────────────────────────────────────────────────────────────

	/** Reload: restart the session (like Pi's /reload). */
	private async reload(): Promise<void> {
		await this.lifecycle.reload();
	}

	// ── Skill invocation ───────────────────────────────────────────────

	/** Skills discovered at startup (for /<skill-name> completion). */
	getSkills(): Skill[] {
		return this._loadedSkills;
	}

	/**
	 * Invoke a skill by name as a user prompt: sends the skill's full body
	 * (plus any arguments) to the agent. Returns false for unknown names so the
	 * caller can fall back to normal slash handling.
	 */
	invokeSkill(name: string, args: string): boolean {
		return this.commands.invokeSkill(name, args);
	}

	/** Prompts discovered at startup (for /<prompt-name> completion). */
	getPrompts(): Prompt[] {
		return this._loadedPrompts;
	}

	/**
	 * Invoke a prompt by name as a user message: sends the prompt's body
	 * (with $ARGUMENTS substituted, or arguments appended) directly — no XML
	 * wrapping, unlike invokeSkill, since a prompt is meant to read exactly as
	 * if the user had typed it. Returns false for unknown names so the caller
	 * can fall back to normal slash handling.
	 */
	invokePrompt(name: string, args: string): boolean {
		return this.commands.invokePrompt(name, args);
	}

	// ── Permissions & interactive questions (inlined from InteractionCoordinator) ─

	/** Answer a pending permission_request. Returns false for unknown ids. */
	respondToPermission(
		toolCallId: string,
		decision: "allow" | "deny" | "always",
	): boolean {
		return this.interactions.respondToPermission(toolCallId, decision);
	}

	/**
	 * Answer a pending question by id. The answer is forwarded to the agent's
	 * resolver. Returns false if the question id is unknown.
	 */
	respondToQuestion(questionId: string, answer: string): boolean {
		return this.interactions.respondToQuestion(questionId, answer);
	}

	/** Deny every pending permission request (abort / shutdown). */
	private denyPendingPermissions(): void {
		this.interactions.denyPending();
	}

	setPermissionMode(mode: PermissionMode): void {
		this.interactions.setMode(mode);
	}

	getPermissionMode(): PermissionMode {
		return this.interactions.mode;
	}

	// ── Sandbox mode (see tool-router.ts) ───────────────────────────────

	getSandboxMode(): SandboxProfile {
		return this.toolRouter.getSandboxMode();
	}

	setSandboxMode(mode: SandboxProfile): void {
		this.toolRouter.setSandboxMode(mode);
	}

	cycleSandboxMode(): SandboxProfile {
		return this.toolRouter.cycleSandboxMode();
	}

	// ── Model cycling ──────────────────────────────────────────────────

	async getState(): Promise<Record<string, unknown>> {
		// Status is a snapshot, not a synchronization barrier for external MCP
		// transports. The manager UI provides explicit awaited refresh operations.
		if (!this.toolRouter.hasMcpLoadStarted()) {
			void this.toolRouter.loadMcpToolsOnce().catch(error =>
				this.events.reportError(error, {
					component: "mcp",
					operation: "load-tools",
					recoverable: true,
				}),
			);
		}
		const context = this.activity.setContext(this.measureContextTokens());
		return projectRuntimeStatus({
			config: this.config,
			toolNames: runtimeToolNames(this.session?.tools, this._defaultTools),
			mcpServerCount: this.toolRouter.getMcpServerCount(),
			mcpToolCount: this.toolRouter.getMcpToolCount(),
			mcpErrors: this.toolRouter.getMcpErrors(),
			contextTokens: context.tokens,
			contextMaxTokens: context.maxTokens,
			runtimeState: this.session?.runtimeState,
			configPath: this.configPath,
			reasoner: this.getReasonerStatus(),
		});
	}

	async getPluginSnapshot(): Promise<PluginCommandResult> {
		return this.plugins.snapshot();
	}

	async getMcpSnapshot(): Promise<McpSnapshotResult> {
		return this.toolRouter.getMcpSnapshot();
	}

	async setMcpServerEnabled(
		serverName: string,
		enabled: boolean,
	): Promise<McpToggleResult> {
		return this.toolRouter.setMcpServerEnabled(serverName, enabled);
	}

	async setPluginEnabled(
		pluginId: string,
		enabled: boolean,
	): Promise<PluginCommandResult> {
		return this.plugins.setEnabled(pluginId, enabled);
	}

	async runPluginCommand(input: string): Promise<string> {
		return this.plugins.runCommand(input);
	}

	getReasonerStatus(): string {
		return this.agentCoordinator?.getReasonerStatus() ?? "none";
	}

	/** Directly invoke the spawn_agent tool without going through the LLM. */
	spawnAgentDirectly(task: string, agent?: string): void {
		this.agentCoordinator?.spawnAgentDirectly(task, agent);
	}

	/** Whether MCP discovery has started but not finished — lets the TUI show
	 * a "loading" status while background discovery is in flight. */
	isMcpLoading(): boolean {
		return this.toolRouter.isMcpLoading();
	}

	updateSettings(patch: RuntimeSettingsPatch): void {
		this.runtimeConfiguration.update(patch);
	}

	/** Return structured settings data for the overlay UI. */
	getSettingsData(): RuntimeSettingsView {
		return this.runtimeConfiguration.read();
	}

	get compression(): Pick<
		LegroomGateway,
		| "isEnabled"
		| "compressWithStore"
		| "storeRetrieve"
		| "storeStats"
		| "workerStats"
		| "workerHistory"
		| "calibrationStatus"
		| "calibrationRecord"
	> {
		return this.legroom;
	}

	get memory(): Pick<
		MemoriamGateway,
		| "isEnabled"
		| "observe"
		| "getContext"
		| "recall"
		| "listMemories"
		| "removeMemory"
		| "consolidate"
		| "listObservations"
		| "searchObservations"
		| "clearObservations"
		| "listSessions"
		| "clearSessions"
		| "workerStats"
	> {
		return this.memoriam;
	}

	/** Use the user-facing conversation session as the hook and memory session. */
	useConversationSession(
		sessionId: string,
		durableSession?: SessionStore,
	): void {
		if (this.work.isActive())
			throw new Error(
				"Interrupt active work before switching conversation sessions",
			);
		if (!sessionId.trim()) return;
		this.kernelManager.use(sessionId);
		this.goals.switchSession(sessionId);
		if (sessionId !== this.sessionId) this.tasks.clear();
		this.identity.use(sessionId, durableSession);
	}

	/** Rename the Memoriam session metadata (best-effort). */
	async renameConversationSession(
		sessionId: string,
		name: string,
	): Promise<void> {
		if (!this.memoriamEnabled) return;
		try {
			await this.memoriam.updateSession(sessionId, { name: name.trim() });
		} catch {
			// Fail open — memory metadata rename is not load-bearing.
		}
	}

	reset(): void {
		if (this.work.isActive())
			throw new Error(
				"Interrupt active work before resetting the conversation",
			);
		this.goals.pause("Conversation reset. Use /goal resume to continue.");
		this.tasks.clear();
		this.lifecycle.reset();
	}

	async cancel(): Promise<AbortResult | null> {
		// A turn blocked on an approval must unblock to abort cleanly.
		this.denyPendingPermissions();
		try {
			return await this.work.cancel();
		} catch (error) {
			const normalized =
				error instanceof Error ? error : new Error(String(error));
			this.events.notifyError(normalized);
			throw normalized;
		}
	}

	/** Manual context compaction. Returns { tokensSaved, tokensBefore, tokensAfter } or null if nothing to compact. */
	async compact(mode?: "shake" | "auto" | "llm" | "snapcompact"): Promise<{
		tokensSaved: number;
		tokensBefore: number;
		tokensAfter: number;
	} | null> {
		const injected = this.ttsrCoordinator.persistInjected();

		// Without an explicit mode the session compactor uses the configured
		// `compaction.mode` (default "auto").
		const result = await this.sessions.compact(mode);
		if (result) {
			this.ttsrCoordinator.restoreInjected(injected);
		}
		return result;
	}

	// ── Conversation branching ─────────────────────────────────────────────

	/** Fork the conversation; returns the new branch id, or null if no harness. */
	fork(): string | null {
		return this.sessions.fork();
	}

	/**
	 * Summarize the active branch and merge it back into the parent. Returns the
	 * summary text, or null if nothing to summarize / no harness.
	 */
	async branchSummary(): Promise<string | null> {
		return this.sessions.branchSummary();
	}

	/**
	 * Rewind to the checkpoint taken before the last prompt: restores the
	 * conversation AND the files that turn wrote via the write tools. Returns
	 * what was restored, or null when there is nothing to rewind / a turn is
	 * running.
	 */
	rewind(): { messages: number; filesRestored: number } | null {
		return this.sessions.rewind();
	}

	/** Discard the active branch without merging. Returns true if one was discarded. */
	discardBranch(): boolean {
		return this.sessions.discardBranch();
	}

	// ── State management ─────────────────────────────────────────────────

	async init(): Promise<Record<string, unknown>> {
		if (!(await this.lifecycle.initialize())) return {};
		const toolNames = runtimeToolNames(this.session?.tools, this._defaultTools);
		const status = this.toolRouter.getStatus();
		const pluginStatus = this.plugins.status();
		const context = this.activity.context();
		const info = projectInitializationStatus({
			config: this.config,
			toolNames,
			mcpServerCount: status.mcpServerCount,
			mcpToolCount: status.mcpToolCount,
			mcpErrors: status.mcpErrors,
			contextTokens: context.tokens,
			contextMaxTokens: context.maxTokens || this.config.contextWindowTokens,
			runtimeState: this.session?.runtimeState,
			configPath: this.configPath,
			reasoner: this.getReasonerStatus(),
			mcpLoaded: status.mcpLoaded,
			mcpLoading: status.mcpLoading,
			enabledPluginRoots: status.enabledPluginRoots,
			loadedSkills: status.loadedSkills,
			skillsInjected: status.skillsInjected,
			skillsVisible: status.skillsVisible,
			pluginCount: pluginStatus.pluginCount,
			hookResult: pluginStatus.hookResult,
		});
		// Explicitly signal ready so the TUI status bar doesn't get stuck in
		// streaming after init.
		this.emit({ type: "phase", state: "ready" });
		return info;
	}

	getExtensionCommands(): Array<{
		name: string;
		description: string;
		usage?: string;
		acceptsArgs?: boolean;
	}> {
		return this.extensions.getCommands();
	}

	invokeExtensionCommand(
		name: string,
		args: string,
	): Promise<string | undefined> {
		return this.extensions.executeCommand(name, args);
	}

	stop(): Promise<void> {
		return this.work.stop(async () => {
			try {
				await this.lifecycle.stop();
			} finally {
				this.tasks.close();
			}
		});
	}

	isActive(): boolean {
		return this.work.isActive();
	}

	/** Terminal core outcome, available before shutdown drops the session. */
	getRunOutcome() {
		return this.session?.runtimeState.outcome;
	}

	getMessages(): Message[] {
		return this.session?.messages || [];
	}

	/** Return full context as formatted text for /context command.
	 *
	 * Memoriam memory context is injected into the provider payload by the
	 * beforeProviderPayload hook rather than composed here, so it does not
	 * appear in this synchronous inspection view.
	 */
	getContext(): string {
		const msgs = this.getMessages();
		const inspection = inspectContext({
			messages: msgs,
			systemPrompt: this.config.systemPrompt || "",
			memoryContext: "",
			toolDefinitions: this.getTools().toToolDefinitions(),
		});
		this.activity.setContext(inspection.tokens);
		return inspection.text;
	}

	getContextSourceMap(memoryContext: string = ""): Array<{
		name: string;
		tokens: number;
		detail: string;
	}> {
		return contextSources({
			messages: this.getMessages(),
			systemPrompt: this.config.systemPrompt || "",
			memoryContext,
			toolDefinitions: this.getTools().toToolDefinitions(),
		});
	}

	/** Canonical size used by /context, /status, and the status bar. */
	private measureContextTokens(): number {
		const messages = this.getMessages();
		const toolDefinitions = this.getTools().toToolDefinitions();
		return measureInspectionTokens({
			messages,
			systemPrompt: this.config.systemPrompt || "",
			memoryContext: "",
			toolDefinitions,
		});
	}

	private publishContextUsage(): void {
		const current = this.activity.context();
		const context = this.activity.setContext(
			this.measureContextTokens(),
			current.maxTokens || this.config.contextWindowTokens,
		);
		this.emit({
			type: "context_update",
			tokens: context.tokens,
			maxTokens: context.maxTokens,
			compacted: false,
		});
	}

	getTools(): ToolRegistry {
		const live = this.session?.tools;
		if (live) return live;
		return buildToolRegistry(this.toolRouter, {
			cwd: this.config.cwd,
			allowedPaths: this.config.allowedPaths,
			allowAllPaths: this.config.allowAllPaths,
			cacheSize: this.config.cacheSize,
			cacheTtlMs: this.config.cacheTtlMs,
			maxResultChars: this.config.truncation?.toolResultMaxChars,
			skills: this.toolRouter.getLoadedSkills().map(skill => ({
				name: skill.name,
				content: skill.content,
				path: skill.filePath,
			})),
			memory: this.memoryToolContext(),
		});
	}

	/**
	 * Memory tool context shared by the tool registry and URL completion:
	 * the memoriam worker's observation/memory listings, normalized to the
	 * plain { id, content } shape the internal-URL handlers consume.
	 */
	private memoryToolContext():
		| {
				listObservations: (
					sessionId: string,
					limit: number,
				) => Promise<Array<{ id: string; content: string }>>;
				listMemories: (
					query?: Record<string, unknown>,
				) => Promise<Array<{ id: string; content: string }>>;
		  }
		| undefined {
		if (!this.memoriamEnabled) return undefined;
		return {
			listObservations: (sessionId: string, limit: number) =>
				this.memory
					.listObservations(sessionId, limit)
					.then((results: unknown[]) =>
						results.map(r => ({
							id: String((r as Record<string, unknown>).id ?? ""),
							content: String((r as Record<string, unknown>).content ?? ""),
						})),
					),
			listMemories: (query?: Record<string, unknown>) =>
				this.memory.listMemories(query).then((results: unknown[]) =>
					results.map(r => ({
						id: String((r as Record<string, unknown>).id ?? ""),
						content: String((r as Record<string, unknown>).content ?? ""),
					})),
				),
		};
	}

	/** Internal-URL schemes whose handlers support host/path completion in the input bar. */
	urlCompletionSchemes(): string[] {
		return this.toolRouter.internalUrlCompletionSchemes();
	}

	/**
	 * Candidates for a `scheme://<query>` token typed in the input bar, using
	 * the same skills/memory context the tools resolve URLs with. Returns
	 * null when the scheme has no completions.
	 */
	async completeInternalUrl(
		scheme: string,
		query: string,
	): Promise<Array<{ value: string; description?: string }> | null> {
		return this.toolRouter.completeInternalUrl(scheme, query, {
			cwd: this.config.cwd,
			skills: this.toolRouter.getLoadedSkills().map(skill => ({
				name: skill.name,
				content: skill.content,
				path: skill.filePath,
			})),
			memory: this.memoryToolContext(),
		});
	}

	/**
	 * Execute a bash command directly (for user_bash / !command in the input bar).
	 * Returns the command output and exit code.
	 */
	async executeBashCommand(command: string): Promise<{
		output: string;
		exitCode: number;
	}> {
		return this.processScope.run(() => this.processCommands.execute(command));
	}

	/**
	 * Execute Python code directly (for $code in the input bar).
	 * Returns the execution output.
	 */
	async executePythonCommand(code: string): Promise<{
		output: string;
		error?: string;
	}> {
		return this.pythonCommands.execute(code);
	}
}

export {
	getProjectRulesDirs,
	getSkillsDirs,
} from "./resources/resource-directories.ts";
