import type { compactToFit } from "../context/compaction/engine/index.ts";
import type { AcceptanceConfig } from "../contracts/acceptance.ts";
import type { AgentConfig } from "../contracts/config.ts";
import type { Message } from "../contracts/messages.ts";
import type { OutputGuard } from "../guards/output-guard.ts";
import type { HarnessInterventionController } from "../policy/intervention-controller.ts";
import type { AgentRunController } from "../policy/run-controller.ts";
import type { LLMBackend } from "../providers/backend.ts";
import type { TtsrManager } from "../rules/ttsr-manager.ts";

/** Configuration understood by the agent execution mechanism. */
type AgentLoopOptions = Pick<
	AgentConfig,
	| "acceptance"
	| "allowAllPaths"
	| "allowedPaths"
	| "cacheSize"
	| "cacheTtlMs"
	| "contextWindowTokens"
	| "convertToLlm"
	| "cwd"
	| "executionProfile"
	| "hookSessionId"
	| "hooks"
	| "inferenceMode"
	| "maxIterations"
	| "maxParallelTools"
	| "maxRetries"
	| "maxTokens"
	| "maxTotalTokens"
	| "model"
	| "models"
	| "onPermissionRequest"
	| "onQuestionRequest"
	| "permissions"
	| "runBudget"
	| "retainToolOutput"
	| "streamOptions"
	| "stopPolicies"
	| "systemPrompt"
	| "taskLedger"
	| "temperature"
	| "thinkingLevel"
	| "toolExecution"
	| "tools"
	| "truncation"
	| "turnTimeoutMs"
	| "verifiedStopEnabled"
>;

/** Host compaction may cooperate with the run's cancellation signal. */
export type ContextCompactor = (
	messages: Parameters<typeof compactToFit>[0],
	options: Parameters<typeof compactToFit>[1],
	signal?: AbortSignal,
) => ReturnType<typeof compactToFit>;

export interface AgentLoopConfig extends AgentLoopOptions {
	backend: LLMBackend;
	/** Host-owned compaction policy and lifecycle shared by all loop paths. */
	compactContext?: ContextCompactor | undefined;
	signal?: AbortSignal | undefined;
	onContextCompacted?: (messages: Message[]) => Promise<void> | void;
	/** Final canonical history, including persistent prepareNextTurn replacements. */
	onContextUpdated?: (messages: Message[]) => Promise<void> | void;
	/** Only request/tool settings refresh. Run limits, policy, and controllers stay fixed. */
	refreshNextTurnConfig?: (
		signal?: AbortSignal,
	) => NextTurnConfig | Promise<NextTurnConfig>;
	outputGuard?: OutputGuard | null;
	ttsrManager?: TtsrManager | null;
	getAcceptanceConfig?: () => AcceptanceConfig | undefined;
	interventionController?: HarnessInterventionController;
	runController?: AgentRunController;
	durableBudgetState?: {
		providerCalls: number;
		toolCalls: number;
		tokens: number;
		startedAt?: number | undefined;
	};
	onBudgetConsumed?: (
		resource: "provider_call" | "tool_call" | "token",
		amount: number,
	) => void;
}

const NEXT_TURN_KEYS = [
	"backend",
	"allowAllPaths",
	"allowedPaths",
	"contextWindowTokens",
	"convertToLlm",
	"hooks",
	"inferenceMode",
	"maxParallelTools",
	"maxRetries",
	"maxTokens",
	"model",
	"models",
	"onPermissionRequest",
	"onQuestionRequest",
	"permissions",
	"retainToolOutput",
	"streamOptions",
	"systemPrompt",
	"temperature",
	"thinkingLevel",
	"toolExecution",
	"tools",
	"truncation",
	"turnTimeoutMs",
] as const satisfies readonly (keyof AgentLoopConfig)[];

/** Values whose consumers are rebuilt or read again for the next provider/tool turn. */
export type NextTurnConfig = Partial<
	Pick<AgentLoopConfig, (typeof NEXT_TURN_KEYS)[number]>
>;

/** Also filter structurally wider objects and JavaScript hosts at the refresh seam. */
export function selectNextTurnConfig(config: NextTurnConfig): NextTurnConfig {
	const patch: NextTurnConfig = {};
	for (const key of NEXT_TURN_KEYS) {
		if (Object.hasOwn(config, key))
			Object.assign(patch, { [key]: config[key] });
	}
	return patch;
}
