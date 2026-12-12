import {
	claudeToolMatcherName,
	createClaudeCodeHookLayer,
} from "../../adapters/claude-code/hooks/adapter.ts";
import { createHookEvaluator } from "../../adapters/claude-code/hooks/evaluator.ts";
import {
	runHookEvent,
	runSessionStartHooks,
} from "../../adapters/claude-code/runtime.ts";
import { ContextLearningStore } from "../../context/context-learning-store.ts";
import { AgentSession } from "../../engine/agent/agent-session.ts";
import type { RuntimeEvent } from "../../engine/contracts/events.ts";
import type { AgentConfig, LLMBackend, Message } from "../../engine/index.ts";
import {
	type AbortResult,
	estimateChatPayloadTokens,
	type SessionStore,
	type TtsrManager,
} from "../../engine/index.ts";
import type { ExtensionRegistry } from "../../features/extensions/extensions.ts";

import type { AgentBridgeOptions } from "../types.ts";
import { ConversationQueues } from "./conversation-queues.ts";

export interface ConversationSessionDependencies {
	config: () => AgentConfig;
	taskLedger?: AgentConfig["taskLedger"];
	ensurePluginsStarted?: ((source: string) => Promise<void>) | undefined;
	backend: LLMBackend;
	extensions: () => ExtensionRegistry;
	emit: (event: RuntimeEvent) => void;
	contextChanged: () => void;
	contextCompacted: (tokens: number) => void;
	compaction?: AgentBridgeOptions["compaction"];
	ttsrManager?: TtsrManager | null;
}

/** Owns the live AgentSession and every invariant required to construct it. */
export class ConversationSession {
	private currentSession: AgentSession | null = null;
	private sessionId: string;
	private durableSession?: SessionStore;
	readonly queues: ConversationQueues;

	constructor(
		private readonly dependencies: ConversationSessionDependencies,
		initialSessionId: string,
	) {
		this.sessionId = initialSessionId;
		this.queues = new ConversationQueues(() => this.currentSession);
	}

	get current(): AgentSession | null {
		return this.currentSession;
	}

	/** Internal migration seam for bridge tests that provide an in-memory session adapter. */
	replace(session: AgentSession | null): void {
		this.currentSession = session;
	}

	ensure(): AgentSession {
		if (this.currentSession) return this.currentSession;

		const { backend, emit, extensions } = this.dependencies;
		const config = this.dependencies.config();
		const contextLearning = new ContextLearningStore(
			config.cwd ?? process.cwd(),
		);
		const session = new AgentSession({
			config: {
				...config,
				taskLedger: this.dependencies.taskLedger ?? config.taskLedger,
			},
			backend,
			cwd: config.cwd,
			maxIterations: config.maxIterations,
			contextLearning: {
				initialState: contextLearning.load(),
				onStateChange: state => contextLearning.save(state),
			},
			ttsrManager: this.dependencies.ttsrManager,
			onEvent: event => emit(event as RuntimeEvent),
			extensionRunner: extensions().runner ?? undefined,
			pluginHookFactory: context =>
				createClaudeCodeHookLayer({
					enabled: context.enabled,
					evaluateHook: createHookEvaluator({
						config: this.dependencies.config,
						backend: () => this.dependencies.backend,
						tools: () => context.tools,
					}),
					onPermissionRequest: (request, signal) =>
						this.dependencies.config().onPermissionRequest?.(request, signal) ??
						Promise.resolve("deny"),
					sessionId: context.sessionId,
					transcriptPath: context.transcriptPath,
					cwd: context.cwd,
					getMatcherValue: toolName => {
						const tool = context.tools.find(item => item.name === toolName);
						return (
							tool?.hookAliases?.join("|") || claudeToolMatcherName(toolName)
						);
					},
				}),
			pluginLifecycle: {
				sessionStart: async (context, source) => {
					if (this.dependencies.ensurePluginsStarted)
						return this.dependencies.ensurePluginsStarted(source);
					await runSessionStartHooks({
						source,
						session_id: context.sessionId,
						transcript_path: context.transcriptPath,
						cwd: context.cwd,
					});
				},
				sessionEnd: async (context, reason) => {
					await runHookEvent("SessionEnd", {
						session_id: context.sessionId,
						transcript_path: context.transcriptPath,
						cwd: context.cwd,
						reason,
					});
				},
				preCompact: async context => {
					await runHookEvent(
						"PreCompact",
						{
							trigger: context.compactionReason ?? "auto",
							matcher_value: context.compactionReason ?? "auto",
							custom_instructions: "",
							session_id: context.sessionId,
							transcript_path: context.transcriptPath,
							cwd: context.cwd,
						},
						{ signal: context.signal },
					);
				},
				postCompact: async context => {
					await runHookEvent(
						"PostCompact",
						{
							trigger: context.compactionReason ?? "auto",
							matcher_value: context.compactionReason ?? "auto",
							compact_summary: context.compactionSummary ?? "",
							session_id: context.sessionId,
							transcript_path: context.transcriptPath,
							cwd: context.cwd,
						},
						{ signal: context.signal },
					);
				},
			},
		});

		session.setSessionId(this.sessionId);
		if (this.durableSession) session.attachSession(this.durableSession);
		if (this.dependencies.compaction) {
			session.setAutoCompactionSettings(this.dependencies.compaction);
		}
		session.observe({
			settled: nextTurnCount => {
				if (nextTurnCount === 0) return;
				emit({
					type: "notice",
					level: "info",
					label: "Continuation",
					text: `${nextTurnCount} next-turn message(s) queued; continuation will start after settlement.`,
				});
			},
		});

		this.currentSession = session;
		return session;
	}

	use(sessionId: string, durableSession?: SessionStore): void {
		this.sessionId = sessionId;
		this.durableSession = durableSession;
		this.currentSession?.setSessionId(sessionId);
		if (durableSession) this.currentSession?.attachSession(durableSession);
	}

	restoreHistory(messages: Message[]): boolean {
		try {
			this.ensure().setHistory(messages);
			this.dependencies.contextChanged();
			return true;
		} catch {
			return false;
		}
	}

	async abort(): Promise<AbortResult | null> {
		return (await this.currentSession?.abort()) ?? null;
	}

	async compact(mode?: "shake" | "auto" | "llm" | "snapcompact"): Promise<{
		tokensSaved: number;
		tokensBefore: number;
		tokensAfter: number;
	} | null> {
		if (!this.currentSession) return null;
		const tokensSaved = await this.currentSession.compact(mode);
		if (tokensSaved === null) return null;
		const tokensAfter = await estimateChatPayloadTokens(
			this.currentSession.messages,
		);
		const tokensBefore = tokensAfter + tokensSaved;
		this.dependencies.contextCompacted(tokensAfter);
		return { tokensSaved, tokensBefore, tokensAfter };
	}

	fork(): string | null {
		return this.currentSession?.fork() ?? null;
	}

	async branchSummary(options?: {
		customInstructions?: string;
	}): Promise<string | null> {
		if (!this.currentSession) return null;
		const summary = await this.currentSession.branchSummary(options);
		this.dependencies.contextChanged();
		return summary;
	}

	rewind(): { messages: number; filesRestored: number } | null {
		try {
			const restored = this.currentSession?.rewind() ?? null;
			if (restored) this.dependencies.contextChanged();
			return restored;
		} catch {
			return null;
		}
	}

	discardBranch(): boolean {
		const discarded = this.currentSession?.discardBranch() ?? false;
		if (discarded) this.dependencies.contextChanged();
		return discarded;
	}

	clearAndDrop(): void {
		this.currentSession?.clearHistory();
		this.drop();
	}

	drop(): void {
		this.replace(null);
	}
}
