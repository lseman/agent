import { ContextLearningStore } from "../../context/context-learning-store.ts";
import { AgentSession } from "../../engine/agent/agent-session.ts";
import type { AgentSessionOptions } from "../../engine/agent/types.ts";
import type { CompactionSettings } from "../../engine/context/compaction/engine/index.ts";
import type { RuntimeEvent } from "../../engine/contracts/events.ts";
import type { ExtensionRunner } from "../../engine/extensions/runner.ts";
import type { AgentConfig, LLMBackend, Message } from "../../engine/index.ts";
import {
	type AbortResult,
	estimateChatPayloadTokens,
	type SessionStore,
	type TtsrManager,
} from "../../engine/index.ts";

import { ConversationQueues } from "./conversation-queues.ts";

export interface ConversationSessionDependencies {
	integration?: Pick<
		AgentSessionOptions,
		"pluginHookFactory" | "pluginLifecycle"
	>;
	config: () => AgentConfig;
	taskLedger?: AgentConfig["taskLedger"];
	backend: LLMBackend;
	extensionRunner: () => ExtensionRunner | undefined;
	emit: (event: RuntimeEvent) => void;
	contextChanged: () => void;
	contextCompacted: (tokens: number) => void;
	compaction?: Partial<CompactionSettings>;
	ttsrManager?: TtsrManager | null;
}

/** Owns the live AgentSession and every invariant required to construct it. */
export class ConversationSession {
	private currentSession: AgentSession | null = null;
	private sessionId: string;
	private durableSession?: SessionStore;
	private readonly backendBinding: Pick<AgentConfig, "model" | "baseUrl">;
	readonly queues: ConversationQueues;

	constructor(
		private readonly dependencies: ConversationSessionDependencies,
		initialSessionId: string,
	) {
		this.sessionId = initialSessionId;
		const { model, baseUrl } = dependencies.config();
		this.backendBinding = { model, baseUrl };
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

		const { backend, emit, extensionRunner } = this.dependencies;
		const config = this.dependencies.config();
		const selectedBackend =
			config.model === this.backendBinding.model &&
			config.baseUrl === this.backendBinding.baseUrl
				? backend
				: (backend.withEndpoint?.(config.model, config.baseUrl) ??
					backend.withModel(config.model));
		const contextLearning = new ContextLearningStore(
			config.cwd ?? process.cwd(),
		);
		const session = new AgentSession({
			config: {
				...config,
				taskLedger: this.dependencies.taskLedger ?? config.taskLedger,
			},
			backend: selectedBackend,
			cwd: config.cwd,
			maxIterations: config.maxIterations,
			contextLearning: {
				initialState: contextLearning.load(),
				onStateChange: state => contextLearning.save(state),
			},
			ttsrManager: this.dependencies.ttsrManager,
			onEvent: event => emit(event as RuntimeEvent),
			extensionRunner: extensionRunner(),
			pluginHookFactory: this.dependencies.integration?.pluginHookFactory,
			pluginLifecycle: this.dependencies.integration?.pluginLifecycle,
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
