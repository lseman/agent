import type {
	AgentConfig,
	AgentModelConfig,
	ThinkingFormat,
	Tool,
	TruncationConfig,
	WebSearchConfig,
} from "@logician/log-core";
import type {
	PermissionMode,
	PermissionRules,
} from "@logician/log-core/permissions";
import type { AgentProtocolNotification } from "@logician/log-core/protocol";
import type { FrameConfig } from "@logician/log-snapcompact";
import type { LegroomSdkConfig } from "../features/legroom/worker.ts";
import type { MemoriamSdkConfig } from "../features/memoriam/worker.ts";
import type { ReasonerConfig } from "../features/reasoning/index.ts";

export type ProtocolCallback = (
	notification: AgentProtocolNotification,
) => void;
export type ErrorCallback = (error: Error) => void;

export type RuntimeSettingsPatch = Partial<
	Pick<
		AgentConfig,
		| "thinkingLevel"
		| "temperature"
		| "inferenceMode"
		| "maxTokens"
		| "maxIterations"
		| "executionProfile"
		| "duplicateGuardEnabled"
		| "failureGuardEnabled"
		| "progressStopEnabled"
		| "continuationEnabled"
		| "autoRetryEnabled"
		| "proactiveCompactionEnabled"
		| "rtkProxyEnabled"
		| "graphicianEnabled"
		| "fffgrepEnabled"
	>
> & {
	reasonerId?: string;
	steeringInterrupt?: boolean;
	postEditDiagnostics?: boolean;
	legroomEnabled?: boolean;
	memoriamEnabled?: boolean;
	guardMode?: "auto" | "on" | "off";
};

// ── Per-capability config namespaces ────────────────────────────────────────
// One namespace per RuntimeContext slot (see bridge/capability-context.ts):
// each manager's constructor options nest under the matching key instead of
// living flush with AgentBridgeOptions' ~65 AgentConfig-forwarded fields.
// Fields with no manager behind them (temperature, guardsEnabled, ...) stay
// flat — namespacing those would rename every AgentConfig-forwarded field
// for no seam benefit, since there's nothing to swap behind them.

interface LspCapabilityConfig {
	enabled?: boolean;
	timeoutMs?: number;
	serverOverrides?: Record<
		string,
		{ command: string; args?: string[]; languageId: string }
	>;
}

interface RepositoryMapCapabilityConfig {
	enabled?: boolean;
	maxTokens?: number;
}

interface PermissionsCapabilityConfig {
	mode?: PermissionMode;
	rules?: PermissionRules;
}

interface ExtensionsCapabilityConfig {
	dirs?: { user?: string; paths?: string[] };
}

interface EventStreamConfig {
	/** Number of protocol notifications retained for reconnect replay. */
	historyCapacity?: number;
}

export interface AgentBridgeOptions {
	configPath?: string;
	baseUrl: string;
	model: string;
	models?: AgentModelConfig[];
	chatTemplate?: string;
	temperature?: number;
	maxTokens?: number;
	maxIterations?: number;
	thinkingLevel?: AgentConfig["thinkingLevel"];
	/** Wire format for thinking control on the LLM endpoint (pi compat.thinkingFormat). */
	thinkingFormat?: ThinkingFormat;
	inferenceMode?: AgentConfig["inferenceMode"];
	executionProfile?: AgentConfig["executionProfile"];
	contextWindowTokens?: number;
	toolExecution?: AgentConfig["toolExecution"];
	maxParallelTools?: AgentConfig["maxParallelTools"];
	runtimeHooksEnabled?: boolean;
	steeringInterrupt?: boolean;
	maxTotalTokens?: number;
	autoStartMcp?: boolean;
	tools?: Tool[];
	extraTools?: Tool[];
	cwd?: string;
	systemPrompt?: string;
	webSearch?: Partial<WebSearchConfig>;
	guardsEnabled?: boolean;
	duplicateGuardEnabled?: boolean;
	failureGuardEnabled?: boolean;
	duplicateToolThreshold?: number;
	toolFailureLoopThreshold?: number;
	progressStopEnabled?: boolean;
	verifiedStopEnabled?: boolean;
	proactiveCompactionEnabled?: boolean;
	compaction?: {
		enabled?: boolean;
		reserveTokens?: number;
		keepRecentTokens?: number;
		/** Compaction strategy (see LogicianTuiConfig.compaction.mode). */
		mode?: "auto" | "llm" | "snapcompact" | "shake" | "remote";
		/** Provider-aware frame sizing for snapcompact PNG rendering. */
		frameOptions?: FrameConfig;
	};
	maxParallelAgents?: number;
	continuationEnabled?: boolean;
	postEditDiagnostics?: boolean;
	rtkProxyEnabled?: boolean;
	graphicianEnabled?: boolean;
	fffgrepEnabled?: boolean;
	todoEnabled?: boolean;
	autoRetryEnabled?: boolean;
	maxRetries?: number;
	retryBaseDelayMs?: number;
	turnTimeoutMs?: number;
	cacheSize?: number;
	cacheTtlMs?: number;
	streamOptions?: AgentConfig["streamOptions"];
	allowedPaths?: string[];
	allowAllPaths?: boolean;
	truncation?: TruncationConfig;
	projectTrusted?: boolean;
	reasoner?: string;
	reasonerConfig?: ReasonerConfig;
	legroom?: LegroomSdkConfig;
	memoriam?: MemoriamSdkConfig;

	lsp?: LspCapabilityConfig;
	repositoryMap?: RepositoryMapCapabilityConfig;
	permissions?: PermissionsCapabilityConfig;
	extensions?: ExtensionsCapabilityConfig;
	eventStream?: EventStreamConfig;
	/**
	 * Whether a user can answer interactive prompts. False for headless runs:
	 * features that need approval (cfg:// writes) are not offered.
	 */
	interactive?: boolean;
	ttsr?: {
		enabled?: boolean;
		repeatMode?: "once" | "gap";
		repeatGap?: number;
		contextMode?: "discard" | "keep";
		interruptMode?: "always" | "prose-only" | "tool-only" | "never";
		builtinRules?: boolean;
		disabledRules?: string[];
		/** Ask the session model about judged (`question`) rules. */
		judge?: boolean;
	};
}
