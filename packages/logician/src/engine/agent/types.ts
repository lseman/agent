import type { AdaptiveContextLearningState } from "../context/adaptive-context-controller.ts";
import type { ContextContribution } from "../context/context-engine.ts";
import type {
	AgentConfig,
	AgentHarnessStreamOptions,
} from "../contracts/config.ts";
import type {
	AgentHooks,
	EventHandler,
	Message,
	Tool,
} from "../contracts/messages.ts";
import type { HarnessPhase } from "../events/runtime-state.ts";
import type { ExtensionRunner } from "../extensions/runner.ts";
import type { LLMBackend } from "../providers/backend.ts";
import type { TtsrManager } from "../rules/ttsr-manager.ts";

export interface HarnessObserver {
	event?: EventHandler;
	phaseChange?: (phase: HarnessPhase, previous: HarnessPhase) => void;
	settled?: (nextTurnCount: number) => void;
	queueChange?: (queues: HarnessQueues) => void;
}

/** Inert configuration and observation bundle composed before construction. */
export interface HarnessModule {
	name: string;
	config?: Partial<AgentConfig>;
	observers?: HarnessObserver[];
}

interface HarnessPluginHookContext {
	signal?: AbortSignal | undefined;
	compactionReason?: "auto" | "manual" | undefined;
	compactionSummary?: string | undefined;
	enabled: boolean;
	sessionId: string;
	transcriptPath: string;
	cwd: string;
	tools: Tool[];
}

export interface HarnessPluginHookLayer {
	hooks?: AgentHooks;
	userPromptMessages(prompt: string, signal?: AbortSignal): Promise<Message[]>;
}

export type HarnessPluginHookFactory = (
	context: HarnessPluginHookContext,
) => HarnessPluginHookLayer;

export interface HarnessPluginLifecycle {
	sessionStart(
		context: HarnessPluginHookContext,
		source: string,
	): Promise<void>;
	sessionEnd(context: HarnessPluginHookContext, reason: string): Promise<void>;
	preCompact(context: HarnessPluginHookContext): Promise<void>;
	postCompact(context: HarnessPluginHookContext): Promise<void>;
}

export function defineHarnessModule(module: HarnessModule): HarnessModule {
	return module;
}

export interface AgentSessionOptions {
	config: AgentConfig;
	backend: LLMBackend;
	cwd?: string | undefined;
	maxIterations?: number | undefined;
	extensionRunner?: ExtensionRunner | undefined;
	modules?: HarnessModule[] | undefined;
	pluginHookFactory?: HarnessPluginHookFactory | undefined;
	pluginLifecycle?: HarnessPluginLifecycle | undefined;
	contextLearning?: {
		initialState?: AdaptiveContextLearningState | undefined;
		onStateChange?: ((state: AdaptiveContextLearningState) => void) | undefined;
	};
	/** TTSR manager for mid-stream rule interception. */
	ttsrManager?: TtsrManager | null;
}

/** Request-scoped context supplied by the host for one user-initiated turn. */
export interface HarnessPromptOptions {
	signal?: AbortSignal | undefined;
	contextContributions?: readonly ContextContribution[];
}

export interface HarnessTurnSnapshot {
	/** Host prompt before per-run extension/context/start-hook changes. */
	configuredSystemPrompt: string | undefined;
	promptText: string;
	initialMessages: Message[];
	config: AgentConfig;
	streamOptions: AgentHarnessStreamOptions;
	signal: AbortSignal;
}

export interface HarnessQueues {
	steering: string[];
	followUp: string[];
	nextTurn: string[];
}

export interface AbortResult {
	clearedSteering: string[];
	clearedFollowUp: string[];
	clearedNextTurn: string[];
}
