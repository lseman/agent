// ── Main TUI ──────────────────────────────────────────────────────────────────
// Wires agent-core, transcript, and components together.

import { AutoresearchSession } from "@logician/log-autoresearch";
import {
	AgentRuntime,
	type GoalState,
	type GoalTracker,
	LoopRunner,
} from "@logician/log-runtime/application";
import { createSlashCommands } from "@logician/log-runtime/commands";
import { resolveRuntimeConfig } from "@logician/log-runtime/configuration/runtime";
import {
	Transcript,
	TuiSessionService,
	type Turn,
} from "@logician/log-runtime/sessions";
import {
	createAutoresearchTools,
	getVirtualEnvPythonVersion,
} from "@logician/log-runtime/tools";
import { StatusBar } from "../footer/layout.ts";
import { InputBar } from "../input/input-bar.ts";
import { KillRing } from "../input/kill-ring.ts";
import { UndoStack } from "../input/undo-stack.ts";
import {
	type AutoresearchDashboardAction,
	AutoresearchDashboardOverlay,
} from "../overlays/autoresearch-dashboard.ts";
import { ChoicePopup } from "../overlays/choice-popup.ts";
import { FileMentionPopup } from "../overlays/file-mention-popup.ts";
import {
	InferenceModeSelector,
	type InferenceModeSelectorAction,
} from "../overlays/inference-mode-selector.ts";
import {
	type McpManagerAction,
	McpManagerOverlay,
} from "../overlays/mcp-manager.ts";
import {
	type ModelSelectorAction,
	ModelSelectorOverlay,
} from "../overlays/model-selector.ts";
import { PermissionPopup } from "../overlays/permission-popup.ts";
import {
	type PluginManagerAction,
	PluginManagerOverlay,
} from "../overlays/plugin-manager.ts";
import {
	type QueueManagerAction,
	QueueManagerOverlay,
} from "../overlays/queue-manager.ts";
import {
	type ReasonerSelectorAction,
	ReasonerSelectorOverlay,
} from "../overlays/reasoner-selector.ts";
import { SessionBrowserOverlay } from "../overlays/session-manager.ts";
import {
	type SessionTreeAction,
	SessionTreeOverlay,
} from "../overlays/session-tree.ts";
import {
	type SettingsSelectorAction,
	SettingsSelectorOverlay,
} from "../overlays/settings-overlay.ts";
import { SkillPopup } from "../overlays/skill-popup.ts";
import { SlashPopup } from "../overlays/slash-popup.ts";
import {
	type ThemeSelectorAction,
	ThemeSelectorOverlay,
} from "../overlays/theme-selector.ts";
import type { ThinkingLevelSelectorAction } from "../overlays/thinking-level-selector.ts";
import { ThinkingLevelSelectorOverlay } from "../overlays/thinking-level-selector.ts";
import { UrlPopup } from "../overlays/url-popup.ts";
import { Flex } from "../rendering/flex.ts";
import { ScrollView } from "../rendering/scroll-view.ts";
import { Separator } from "../rendering/separator.ts";
import { TranscriptDisplay } from "../rendering/transcript/display.ts";
import { NewOutputIndicator } from "../rendering/transcript/new-output-indicator.ts";
import {
	INITIAL_TURN_STATE,
	type TurnState,
	turnPhaseIsActive,
} from "../state/turn-state.ts";
import {
	NotificationCenter,
	type NotificationLevel,
} from "../status/notification-center.ts";
import { ResearchWidget } from "../status/research-widget.ts";
import { SteerQueue, type SteerQueueAction } from "../status/steer-queue.ts";
import { TodoBar } from "../status/todo-bar.ts";
import { WorkSurface } from "../status/work-surface.ts";
import { Container, TUI } from "../terminal/core.ts";
import { onHyperlinkSupportChange } from "../terminal/hyperlinks.ts";
import { ImageBudget } from "../terminal/images/image-budget.ts";
import { theme } from "../terminal/theme.ts";
import {
	createLocalHandlers,
	createSlashSubmitHandler,
} from "./commands/index.ts";
import { setupInputHandler as setupInputHandlerImpl } from "./controllers/input.ts";
import {
	handleAutoresearchDashboardAction as handleAutoresearchDashboardActionImpl,
	handleInferenceModeSelectorAction as handleInferenceModeSelectorActionImpl,
	handleMcpManagerAction as handleMcpManagerActionImpl,
	handleModelSelectorAction as handleModelSelectorActionImpl,
	handlePluginManagerAction as handlePluginManagerActionImpl,
	handleQueueManagerAction as handleQueueManagerActionImpl,
	handleReasonerSelectorAction as handleReasonerSelectorActionImpl,
	handleSessionTreeAction as handleSessionTreeActionImpl,
	handleSettingsSelectorAction as handleSettingsSelectorActionImpl,
	handleThemeSelectorAction as handleThemeSelectorActionImpl,
	handleThinkingLevelSelectorAction as handleThinkingLevelSelectorActionImpl,
	openAutoresearchDashboard as openAutoresearchDashboardImpl,
	openInferenceModeSelector as openInferenceModeSelectorImpl,
	openMcpManager as openMcpManagerImpl,
	openModelSelector as openModelSelectorImpl,
	openPluginManager as openPluginManagerImpl,
	openQueueManager as openQueueManagerImpl,
	openReasonerSelector as openReasonerSelectorImpl,
	openSessionTree as openSessionTreeImpl,
	openSettingsSelector as openSettingsSelectorImpl,
	openThemeSelector as openThemeSelectorImpl,
	openThinkingLevelSelector as openThinkingLevelSelectorImpl,
	setThemeByName as setThemeByNameImpl,
	updateFileMentionPopup as updateFileMentionPopupImpl,
	updateSkillPopup as updateSkillPopupImpl,
	updateUrlPopup as updateUrlPopupImpl,
} from "./controllers/overlays/index.ts";
import { setupBridge as setupBridgeImpl } from "./events.ts";
import {
	applyThinkingLevel as applyThinkingLevelImpl,
	cycleExecutionProfile as cycleExecutionProfileImpl,
	cycleInferenceMode as cycleInferenceModeImpl,
	type InferenceMode,
	setExecutionProfile as setExecutionProfileImpl,
	setInferenceMode as setInferenceModeImpl,
	setPlanMode as setPlanModeImpl,
	togglePlanMode as togglePlanModeImpl,
} from "./inference-settings.ts";
import {
	autoSaveTurn,
	handleSessionAction as handleSessionActionImpl,
	openSessionManager as openSessionManagerImpl,
	restoreSession as restoreSessionImpl,
} from "./sessions/controller.ts";

// ── Main TUI ─────────────────────────────────────────────────────────────────

export class LogicianTUI {
	private exitHandler: (() => void) | null = null;
	private stopPromise: Promise<void> | null = null;
	private readonly disposers: Array<() => void> = [];
	private transcriptScroll: ScrollView | null = null;
	// Not private: read/written by the extracted app/*.ts functions through
	// their Ctx interfaces, which LogicianTUI satisfies structurally. Typed as
	// the narrow surface TUI implements — see TuiHandle in terminal/core.ts
	// for what's actually called across app/*.ts.
	tui: TUI;
	bridge: AgentRuntime;
	transcript: Transcript;
	statusPanel: StatusBar;
	todoBar: TodoBar;
	workSurface: WorkSurface;
	researchWidget: ResearchWidget;
	notifications: NotificationCenter;
	steerQueue: SteerQueue;
	inputBar: InputBar;
	slashPopup: SlashPopup;
	fileMentionPopup: FileMentionPopup;
	skillPopup: SkillPopup;
	urlPopup: UrlPopup;
	choicePopup: ChoicePopup;
	choicePopupPreview = false;
	workflowMode: "act" | "plan";
	planPhase: "idle" | "planning" | "awaiting_approval" | "executing" = "idle";
	normalPermissionMode: "acceptAll" | "acceptEdits" | "ask";
	permissionPopup: PermissionPopup;
	pluginManager: PluginManagerOverlay;
	autoresearchDashboard: AutoresearchDashboardOverlay;
	mcpManager: McpManagerOverlay;
	reasonerSelector: InstanceType<typeof ReasonerSelectorOverlay>;
	queueManager: QueueManagerOverlay;
	modelSelector: InstanceType<typeof ModelSelectorOverlay>;
	inferenceModeSelector: InstanceType<typeof InferenceModeSelector>;
	thinkingLevelSelector: InstanceType<typeof ThinkingLevelSelectorOverlay>;
	themeSelector: InstanceType<typeof ThemeSelectorOverlay>;
	settingsSelector: SettingsSelectorOverlay;
	transcriptDisplay: TranscriptDisplay;
	sessionManager: SessionBrowserOverlay;
	sessionTree: SessionTreeOverlay;
	sessionService: TuiSessionService;
	private killRing: KillRing;
	private imageBudget: ImageBudget;
	private undoStack: UndoStack<{ value: string; cursor: number }>;
	loopManager: LoopRunner;
	goalManager: GoalTracker;
	researchManager: AutoresearchSession;
	turnState: TurnState = INITIAL_TURN_STATE;
	loopActive = false;
	private cancellationPending = false;
	configPath?: string;
	thinkingLevel = "off";
	inferenceMode: InferenceMode = "none";
	thinkingDisplayMode: "collapsed" | "summary" | "expanded" = "expanded";
	currentSessionId: string | null = null;
	// Tool call awaiting an interactive allow/deny answer in the input bar.
	pendingPermission: { toolCallId: string; toolName: string } | null = null;

	// Inference mode helper — used by the keyboard shortcut and /settings.
	setInferenceMode(mode: string, persist = true): void {
		setInferenceModeImpl(this, mode, { persist });
	}

	notify(message: string, level: NotificationLevel = "info"): void {
		this.notifications.show(message, level);
	}

	hasActiveTurn(): boolean {
		return this.bridge.isActive() || turnPhaseIsActive(this.turnState.phase);
	}

	async cancelActiveTurn(): Promise<void> {
		if (this.cancellationPending || !this.hasActiveTurn()) return;
		this.cancellationPending = true;
		this.pendingPermission = null;
		const activeTurn = this.transcript.getTurns().at(-1);
		const recoveryPrompt =
			activeTurn && !activeTurn.isComplete
				? (activeTurn.userMessage?.content ?? "")
				: "";
		this.statusPanel.update({ phase: "cancelling" });
		this.statusPanel.startAnimation();
		this.notify("Stopping after the active operation settles…", "info");
		this.tui.requestRender();

		try {
			const cleared = await this.bridge.cancel();
			const clearedCount =
				(cleared?.clearedSteering.length ?? 0) +
				(cleared?.clearedFollowUp.length ?? 0);
			// Do not overwrite anything the user typed while cancellation settled.
			if (recoveryPrompt && this.inputBar.valueText.length === 0) {
				this.inputBar.valueText = recoveryPrompt;
			}
			this.transcript.addSystemMessage(
				`Turn interrupted safely.${recoveryPrompt ? " The prompt was restored to the composer for editing or retry." : ""}` +
					(clearedCount > 0
						? ` Cleared ${clearedCount} queued message${clearedCount === 1 ? "" : "s"}; next-turn messages were preserved.`
						: ""),
			);
			this.transcriptDisplay.setTurns(this.transcript.getTurns());
			this.statusPanel.update({ phase: "ready" });
		} catch (error) {
			this.statusPanel.update({ phase: "error" });
			this.notify(
				`Could not confirm interruption: ${error instanceof Error ? error.message : String(error)}`,
				"error",
			);
		} finally {
			this.cancellationPending = false;
			this.statusPanel.stopAnimation();
			this.tui.requestRender();
		}
	}

	cycleInferenceMode(): void {
		cycleInferenceModeImpl(this);
	}

	setExecutionProfile(profile: "autonomous" | "minimal"): void {
		setExecutionProfileImpl(this, profile);
	}

	cycleExecutionProfile(): "autonomous" | "minimal" {
		return cycleExecutionProfileImpl(this);
	}

	setPlanMode(planning: boolean): "acceptEdits" | "plan" {
		return setPlanModeImpl(this, planning);
	}

	togglePlanMode(): "acceptEdits" | "plan" {
		return togglePlanModeImpl(this);
	}

	constructor(
		runtimeConfig = resolveRuntimeConfig(process.cwd(), process.env, {
			loadProjectConfig: false,
		}),
	) {
		this.workflowMode =
			runtimeConfig.source.workflowMode ??
			(runtimeConfig.bridge.permissions?.mode === "plan" ? "plan" : "act");
		this.normalPermissionMode =
			runtimeConfig.bridge.permissions?.mode === "acceptAll" ||
			runtimeConfig.bridge.permissions?.mode === "ask"
				? runtimeConfig.bridge.permissions.mode
				: "acceptEdits";
		this.configPath = runtimeConfig.configPath;
		this.thinkingLevel = runtimeConfig.bridge.thinkingLevel ?? "off";
		this.inferenceMode =
			(runtimeConfig.bridge.inferenceMode as InferenceMode | undefined) ??
			"none";
		this.researchManager = new AutoresearchSession(
			runtimeConfig.bridge.cwd ?? process.cwd(),
			(message, level) => this.notifications.show(message, level),
		);
		// Reload persisted .auto/log.jsonl state now — equivalent to
		// pi-autoresearch's session_start hook, since this app has one
		// AutoresearchSession per process rather than per pi-session.
		this.researchManager.reload();
		this.researchWidget = new ResearchWidget(this.researchManager);
		this.bridge = new AgentRuntime({
			...runtimeConfig.bridge,
			extraTools: [
				...(runtimeConfig.bridge.extraTools ?? []),
				...createAutoresearchTools(this.researchManager),
			],
		});
		this.transcript = new Transcript();
		this.statusPanel = new StatusBar();
		this.todoBar = new TodoBar();
		this.workSurface = new WorkSurface();
		this.notifications = new NotificationCenter();
		this.steerQueue = new SteerQueue();
		this.inputBar = new InputBar();
		this.slashPopup = new SlashPopup();
		this.fileMentionPopup = new FileMentionPopup();
		this.skillPopup = new SkillPopup();
		this.urlPopup = new UrlPopup();
		this.choicePopup = new ChoicePopup();
		this.permissionPopup = new PermissionPopup();
		this.pluginManager = new PluginManagerOverlay();
		this.autoresearchDashboard = new AutoresearchDashboardOverlay(
			this.researchManager,
		);
		this.mcpManager = new McpManagerOverlay();
		this.reasonerSelector = new ReasonerSelectorOverlay();
		this.queueManager = new QueueManagerOverlay();
		this.modelSelector = new ModelSelectorOverlay();
		this.inferenceModeSelector = new InferenceModeSelector();
		this.themeSelector = new ThemeSelectorOverlay();
		this.settingsSelector = new SettingsSelectorOverlay();
		this.thinkingLevelSelector = new ThinkingLevelSelectorOverlay();
		this.imageBudget = new ImageBudget(8, () => this.tui.requestRender());
		this.transcriptDisplay = new TranscriptDisplay({
			thinkingMode: this.thinkingDisplayMode,
			maxMessageLength:
				runtimeConfig.source.truncation?.transcriptMessageMaxChars,
			// Both caps default to unbounded in every mode. Fullscreen mode's
			// ScrollView already clips painted output to the viewport (only
			// termHeight rows are walked per frame — see paintBox), so dropping
			// old turns/lines here doesn't save render cost, it just stops the
			// user from scrolling back to see them and adds a truncation banner
			// nobody asked for. "regular" mode has no fixed viewport at all —
			// printed lines are handed off to the terminal's own scrollback and
			// never re-rendered, so unbounded is the only sensible behavior
			// there too. transcriptMaxTurns/transcriptMaxRenderedLines in
			// settings.json remain available as an explicit opt-in cap in either
			// mode, for anyone who wants one.
			maxTurns: runtimeConfig.source.transcriptMaxTurns,
			maxRenderedLines: runtimeConfig.source.transcriptMaxRenderedLines,
			simpleTools: runtimeConfig.source.simpleTools,
			imageBudget: this.imageBudget,
		});
		this.transcriptDisplay.setOnAnimationTick(() => this.tui.requestRender());
		// Apply inference mode only after its transcript/status dependencies exist.
		if (runtimeConfig.source.inferenceMode) {
			this.setInferenceMode(runtimeConfig.source.inferenceMode, false);
		}
		this.killRing = new KillRing();
		this.undoStack = new UndoStack();
		this.loopManager = new LoopRunner();
		this.loopManager.setOnTick(async (iteration, prompt) => {
			this.loopActive = true;
			this.transcript.addSystemMessage(
				`🔄 Loop iteration ${iteration}: ${prompt}`,
			);
			this.transcript.addTurn(prompt);
			this.transcriptDisplay.setTurns(this.transcript.getTurns());
			this.tui.requestRender();
			await this.bridge.sendMessage(prompt);
		});
		this.loopManager.setOnStateChange(state => {
			this.loopActive = state !== null;
			this.workSurface.setLoopIteration(state?.iteration ?? 0);
			if (state?.lastError) {
				this.transcript.addSystemMessage(
					`Loop iteration ${state.iteration} failed: ${state.lastError}`,
				);
				this.transcriptDisplay.setTurns(this.transcript.getTurns());
				this.tui.requestRender();
			}
		});

		this.goalManager = this.bridge.goals.tracker;
		this.disposers.push(
			this.goalManager.subscribe((state: Readonly<GoalState> | null) => {
				const visible =
					state?.status === "active" || state?.status === "paused";
				this.statusPanel.update({
					goalCondition:
						visible && state
							? `${state.status === "paused" ? "Paused · " : ""}${state.condition}`
							: undefined,
					goalTurnCount: visible ? state?.turnCount : undefined,
					goalElapsed:
						visible && state
							? Math.round((Date.now() - state.startedAt) / 1000)
							: undefined,
				});
				this.tui?.requestRender();
			}),
		);

		// Create the TUI with hardware cursor support
		this.tui = new TUI(process.stdout, true);
		this.statusPanel.setOnInvalidate(() => this.tui.requestRender());
		// Wire image budget lifecycle into render loop
		this.tui.setOnRenderBegin(() => this.imageBudget.beginPass());
		this.tui.setOnRenderEnd(() => {
			const retry = this.imageBudget.endPass();
			if (retry) this.tui.requestRender();
			// Emit pending image transmits
			for (const transmit of this.imageBudget.takeTransmits()) {
				process.stdout.write(transmit);
			}
			// Emit purge commands for demoted images
			for (const id of this.imageBudget.takePurgeIds()) {
				const purge = `\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`;
				process.stdout.write(purge);
			}
		});
		this.todoBar.setOnInvalidate(() => this.tui.requestRender());
		this.workSurface.setOnInvalidate(() => this.tui.requestRender());

		// ── Session store ────────────────────────────────────────────────────
		this.sessionService = new TuiSessionService(process.cwd());
		this.sessionManager = new SessionBrowserOverlay();
		this.sessionManager.setStore(this.sessionService);
		this.sessionManager.setActionCallback(action =>
			this.handleSessionAction(action),
		);
		this.sessionTree = new SessionTreeOverlay();
		this.sessionTree.setStore(this.sessionService);
		this.sessionTree.setActionCallback(action =>
			this.handleSessionTreeAction(action),
		);
		// Only create initial session — never auto-resume. Sessions are loaded
		// explicitly via the --session CLI flag in index.ts.
		this.currentSessionId = this.sessionService.createSession("New Session");
		this.bridge.useConversationSession(
			this.currentSessionId,
			this.sessionService.getRawSession(this.currentSessionId) ?? undefined,
		);
		this.statusPanel.update({ sessionTitle: "New Session" });

		// Wire up dependencies
		this.inputBar.setKillRing(this.killRing);
		this.inputBar.setUndoStack(this.undoStack);

		// Setup bridge event handling
		this.setupBridge();

		// Setup transcript change handling
		this.setupTranscript();

		// Setup keyboard shortcuts
		this.setupInputHandler();

		// Focus input bar by default
		this.tui.setFocus(this.inputBar);

		// Initial state
		this.transcriptDisplay.setEmptyStateContext({
			workspace:
				process.cwd().split(/[\\/]/).filter(Boolean).at(-1) ?? process.cwd(),
		});
		this.statusPanel.update({
			thinkingLevel: this.thinkingLevel,
			cacheReadTokens: undefined,
			phase: "ready",
			model: runtimeConfig.bridge.model || "local",
			cwd: process.cwd(),
			virtualEnv: process.env.VIRTUAL_ENV,
			virtualEnvPythonVersion: getVirtualEnvPythonVersion(
				process.env.VIRTUAL_ENV,
			),
			contextTokens: 0,
			reasoner: this.bridge.getReasonerStatus(),
			contextMaxTokens: runtimeConfig.bridge.contextWindowTokens,
			permissionMode: runtimeConfig.bridge.permissions?.mode ?? "acceptEdits",
			workflowMode: this.workflowMode,
			executionProfile: runtimeConfig.bridge.executionProfile ?? "minimal",
			rtkProxyEnabled: runtimeConfig.bridge.rtkProxyEnabled ?? false,
			legroomEnabled: runtimeConfig.bridge.legroom?.mode === "sdk",
			memoriamEnabled: runtimeConfig.bridge.memoriam?.mode === "sdk",
			graphicianEnabled: runtimeConfig.bridge.graphicianEnabled ?? true,
			fffgrepEnabled: runtimeConfig.bridge.fffgrepEnabled ?? true,
			// MCP discovery starts in the background the moment the bridge is
			// constructed (ToolRouter's constructor), so it's typically already
			// in flight by the time this status line renders. The "MCP" notice
			// handler in bridge-event-handler.ts flips this back off and fills
			// in the server count once loading actually finishes.
			mcpLoading: this.bridge.isMcpLoading(),
		});

		// Setup slash commands
		const localHandlers = createLocalHandlers(this);
		this.slashPopup.setCommands(createSlashCommands(localHandlers));
		const submitSlashCommand = createSlashSubmitHandler(this);
		this.slashPopup.setOnSubmit((result, dispatch, command) => {
			void submitSlashCommand(result, dispatch, command);
		});
	}

	// ── Bridge setup ─────────────────────────────────────────────────────────

	private setupBridge(): void {
		this.disposers.push(setupBridgeImpl(this));
	}

	// ── Transcript setup ─────────────────────────────────────────────────────

	private setupTranscript(): void {
		const unsubscribe = this.transcript.onChange(() => {
			this.transcriptDisplay.setTurns(this.transcript.getTurns());
			this.transcriptDisplay.setThinkingMode(
				this.transcript.getThinkingDisplayMode(),
			);
			// Steer queue is driven directly by queue_update events (see
			// handleBridgeEvent), not transcript state. Auto-scroll to bottom
			// while already at bottom is handled by the transcript ScrollView's
			// own `follow: "end"` behavior (see buildLayout()) — it re-pins to
			// the new max scroll position on every layout pass as content grows.
			this.tui.requestRender();
		});
		this.disposers.push(unsubscribe);
	}

	// ── Input handling ─────────────────────────────────────────────────────

	private setupInputHandler(): void {
		setupInputHandlerImpl(this);
	}

	/** Auto-save the latest turn to the current session. */
	_autoSaveTurn(): void {
		autoSaveTurn(this);
	}

	/** Handle session manager actions (select, rename, delete, new). */
	private handleSessionAction(action: {
		type: "close" | "select" | "rename" | "delete" | "new";
		sessionId?: string;
		title?: string;
	}): void {
		handleSessionActionImpl(this, action);
	}

	/** Handle session tree actions (navigate, close). */
	private handleSessionTreeAction(action: SessionTreeAction): void {
		handleSessionTreeActionImpl(this, action);
	}

	/** Open the session manager overlay. */
	openSessionManager(): void {
		openSessionManagerImpl(this);
	}

	/** Open the session tree overlay. */
	openSessionTree(): void {
		openSessionTreeImpl(this);
	}

	/** Load turns for a specific session ID (used by --session CLI flag). */
	loadTurns(sessionId: string): Turn[] | undefined {
		return this.sessionService.loadTurns(sessionId);
	}

	/** Restore turns into transcript and bridge (public for CLI --session usage). */
	restoreSession(turns: Turn[]): void {
		restoreSessionImpl(this, turns);
	}

	// ── Layout ─────────────────────────────────────────────────────────────

	private buildLayout(): void {
		// Stack todo bar + question handler above the input bar
		// (both render empty when there's nothing to show, so they only take
		// space when active).
		const pinnedContainer = new Container();
		this.notifications.setOnInvalidate(() => this.tui.requestRender());
		pinnedContainer.addChild(this.notifications);

		pinnedContainer.addChild(this.researchWidget);

		// Interactive pickers join the fixed composer stack. They consume layout
		// space above the input like the TODO/queue region instead of floating
		// over transcript content.
		this.tui.showOverlay(this.slashPopup, {
			anchor: "aboveInput",
			align: "left",
			maxHeight: 12,
		});
		this.tui.showOverlay(this.fileMentionPopup, {
			anchor: "aboveInput",
			align: "left",
			maxHeight: 12,
		});
		this.tui.showOverlay(this.skillPopup, {
			anchor: "aboveInput",
			align: "left",
			maxHeight: 18,
		});
		this.tui.showOverlay(this.urlPopup, {
			anchor: "aboveInput",
			align: "left",
			maxHeight: 18,
		});
		this.tui.showOverlay(this.mcpManager, {
			anchor: "aboveInput",
			align: "left",
			maxHeight: 18,
		});
		// Center-anchored and large, unlike the aboveInput popups above — this
		// is meant to read as a fullscreen dashboard (README: "Ctrl+A opens a
		// scrollable full-terminal dashboard"), not a compact picker.
		this.tui.showOverlay(this.autoresearchDashboard, {
			anchor: "center",
			width: "90%",
			maxHeight: "90%",
		});

		// The dock (input bar + status bar + aboveInput overlays) is OUTSIDE
		// the ScrollView so it stays fixed at the bottom of the viewport even
		// when the user scrolls the transcript up. The ScrollView clips only
		// the TranscriptDisplay to its viewport; the dock renders at a
		// separate y position below the clip region.
		const dock = new Container();
		dock.addChild(this.todoBar);
		dock.addChild(this.workSurface);
		dock.addChild(this.steerQueue);
		this.steerQueue.setCallbacks({
			onAction: action => this.handleSteerQueueAction(action),
		});
		dock.addChild(pinnedContainer);
		dock.addChild(this.tui.getAboveInputOverlaysComponent());
		dock.addChild(new Separator("inputBarBorder"));
		dock.addChild(this.inputBar);
		dock.addChild(new Separator("inputBarBorder"));
		dock.addChild(this.statusPanel);
		// Transcript scrolls and follows newly streamed output; scrolling away
		// disables follow until the user returns to the bottom (Home/End/PageDown
		// or the new-output indicator's click-to-catch-up).
		const transcriptScroll = new ScrollView(this.transcriptDisplay, {
			follow: "end",
			primary: true,
			overscroll: "chain",
			scrollbar: "always",
			scrollbarStyle: (glyph, isThumb) =>
				isThumb ? theme.fg("selected", glyph) : theme.fg("separator", glyph),
		});
		this.transcriptScroll = transcriptScroll;
		this.transcriptDisplay.setScrollView(transcriptScroll);
		this.tui.showOverlay(new NewOutputIndicator(this.transcriptDisplay), {
			anchor: "bottom",
			align: "left",
			nonCapturing: true,
			onClick: () => {
				transcriptScroll.scrollToEnd();
				this.transcriptDisplay.clearNewOutputIndicator();
			},
		});

		// Root is a Flex (column) with ScrollView (grow: 1) + dock (auto).
		// The Flex allocates the remaining height to the ScrollView after the
		// dock takes its natural height. The ScrollView clips its content
		// (TranscriptDisplay) to its rect; the dock is at a different y
		// position, so it's never clipped — always visible at the bottom.
		const root = new Flex([
			{ component: transcriptScroll, basis: 0, grow: 1, shrink: 1, minSize: 1 },
			{ component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
		]);
		this.tui.setLayoutRoot(root);
		this.tui.setInputBarComponent(this.inputBar);
	}

	async openPluginManager(): Promise<void> {
		await openPluginManagerImpl(this);
	}

	handlePluginManagerAction(action: PluginManagerAction): void {
		handlePluginManagerActionImpl(this, action);
	}

	// ── MCP manager ───────────────────────────────────────────────────────

	async openMcpManager(): Promise<void> {
		await openMcpManagerImpl(this);
	}

	handleMcpManagerAction(action: McpManagerAction): void {
		handleMcpManagerActionImpl(this, action);
	}

	// ── Autoresearch dashboard ───────────────────────────────────────────────

	openAutoresearchDashboard(): void {
		openAutoresearchDashboardImpl(this);
	}

	handleAutoresearchDashboardAction(action: AutoresearchDashboardAction): void {
		handleAutoresearchDashboardActionImpl(this, action);
	}

	// ── Reasoner selector ───────────────────────────────────────────────────

	async openReasonerSelector(): Promise<void> {
		await openReasonerSelectorImpl(this);
	}

	handleReasonerSelectorAction(action: ReasonerSelectorAction): void {
		handleReasonerSelectorActionImpl(this, action);
	}

	// ── Queue manager ─────────────────────────────────────────────────────

	openQueueManager(): void {
		openQueueManagerImpl(this);
	}

	handleQueueManagerAction(action: QueueManagerAction): void {
		handleQueueManagerActionImpl(this, action);
	}

	handleSteerQueueAction(action: SteerQueueAction): void {
		if (action.type === "openManager") {
			this.openQueueManager();
			return;
		}
		// action.type === "steerNow"
		if (this.bridge.isActive()) {
			this.bridge.steerNow(action.message);
			this.transcriptDisplay.setTurns(this.transcript.getTurns());
			this.tui.requestRender();
		}
	}

	// ── File mention autocomplete ────────────────────────────────────────

	fileMentionListedCwd: string | null = null;
	fileMentionListing: Promise<string[]> | null = null;

	async updateFileMentionPopup(query: string): Promise<void> {
		await updateFileMentionPopupImpl(this, query);
	}

	async updateSkillPopup(query: string): Promise<void> {
		updateSkillPopupImpl(this, query);
	}

	/** Internal-URL schemes the bridge can complete (skill:// has its own popup). */
	get urlCompletionSchemes(): string[] {
		return this.bridge.urlCompletionSchemes();
	}

	async updateUrlPopup(token: {
		scheme: string;
		token: string;
	}): Promise<void> {
		await updateUrlPopupImpl(this, token);
	}
	openModelSelector(): void {
		openModelSelectorImpl(this);
	}

	handleModelSelectorAction(action: ModelSelectorAction): void {
		handleModelSelectorActionImpl(this, action);
	}

	openInferenceModeSelector(): void {
		openInferenceModeSelectorImpl(this);
	}

	handleInferenceModeSelectorAction(action: InferenceModeSelectorAction): void {
		handleInferenceModeSelectorActionImpl(this, action);
	}

	// ── Theme selector ───────────────────────────────────────────────────

	async openThemeSelector(): Promise<void> {
		await openThemeSelectorImpl(this);
	}

	handleThemeSelectorAction(action: ThemeSelectorAction): void {
		handleThemeSelectorActionImpl(this, action);
	}

	setThemeByName(name: string): boolean {
		return setThemeByNameImpl(name);
	}

	async openSettingsSelector(): Promise<void> {
		await openSettingsSelectorImpl(this);
	}

	openThinkingLevelSelector(): void {
		openThinkingLevelSelectorImpl(this);
	}

	handleSettingsSelectorAction(action: SettingsSelectorAction): void {
		handleSettingsSelectorActionImpl(this, action);
	}

	handleThinkingLevelSelectorAction(action: ThinkingLevelSelectorAction): void {
		handleThinkingLevelSelectorActionImpl(this, action);
	}

	applyThinkingLevel(level: string): void {
		applyThinkingLevelImpl(this, level, { persist: true });
	}

	// ── Start ──────────────────────────────────────────────────────────────

	start(): void {
		this.disposers.push(
			onHyperlinkSupportChange(() => {
				this.transcriptDisplay.invalidate();
				this.tui.requestRender();
			}),
		);
		this.buildLayout();
		this.tui.enableMouse();
		this.tui.start();
	}

	// ── Public accessors for external integration ──────────────────────────

	getSlashPopup(): SlashPopup {
		return this.slashPopup;
	}

	getInputBar(): InputBar {
		return this.inputBar;
	}

	setExitHandler(handler: () => void): void {
		this.exitHandler = handler;
	}

	requestExit(): void {
		if (this.exitHandler) {
			this.exitHandler();
			return;
		}
		void this.stop().then(() => process.exit(0));
	}

	stop(): Promise<void> {
		if (!this.stopPromise) {
			this.stopPromise = (async () => {
				for (const dispose of this.disposers.splice(0).reverse()) dispose();
				this.researchManager.shutdown();
				this.transcriptScroll?.dispose();
				this.transcriptScroll = null;
				this.transcriptDisplay.dispose();
				this.todoBar.dispose();
				this.statusPanel.dispose();
				this.notifications.dispose();
				this.tui.stop();
				await this.bridge.stop();
			})();
		}
		return this.stopPromise;
	}

	getSessionRecoveryTip(): string | null {
		return this.currentSessionId
			? `run \`logician --session ${this.currentSessionId}\` to recover this session\n`
			: null;
	}
}
