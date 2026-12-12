import type {
	AgentConfig,
	AgentEvent,
	Tool,
	WebSearchConfig,
} from "../../engine/index.ts";
import type { ArtifactSource } from "../../resources/artifact-manager.ts";
import { retainToolOutput } from "../../resources/tool-output.ts";
import { eventLogPathFor } from "../environment.ts";
import type { AgentBridgeOptions } from "../types.ts";

export interface AgentConfigFactoryOptions {
	bridge: AgentBridgeOptions;
	artifacts?: ArtifactSource;
	cwd: string;
	sessionId: string;
	transcriptPath: string;
	systemPrompt: string;
	tools: Tool[];
	webSearch: WebSearchConfig;
	permissions: AgentConfig["permissions"];
	hooks: AgentConfig["hooks"];
	onPermissionRequest: NonNullable<AgentConfig["onPermissionRequest"]>;
	onQuestionRequest: NonNullable<AgentConfig["onQuestionRequest"]>;
	onTurnEnd: (turnId: string) => void;
	onEvent: (event: AgentEvent) => void;
}

/** Map bridge-facing options into the core runtime contract in one place. */
export function createAgentConfig(
	options: AgentConfigFactoryOptions,
): AgentConfig {
	const { bridge } = options;
	return {
		baseUrl: bridge.baseUrl,
		retainToolOutput: (content, name) =>
			retainToolOutput(options.artifacts, content, name),
		model: bridge.model,
		models: bridge.models,
		systemPrompt: options.systemPrompt,
		tools: options.tools,
		webSearch: options.webSearch,
		cwd: options.cwd,
		maxIterations: bridge.maxIterations || 30,
		executionProfile: bridge.executionProfile,
		temperature: bridge.temperature,
		maxTokens: bridge.maxTokens,
		thinkingLevel: bridge.thinkingLevel ?? "off",
		inferenceMode: bridge.inferenceMode ?? "none",
		toolExecution: bridge.toolExecution ?? "parallel",
		maxParallelTools: bridge.maxParallelTools,
		contextWindowTokens: bridge.contextWindowTokens,
		runtimeHooksEnabled: bridge.runtimeHooksEnabled ?? true,
		hookSessionId: options.sessionId,
		hookTranscriptPath: options.transcriptPath,
		eventLogPath: eventLogPathFor(options.transcriptPath),
		steeringInterrupt: bridge.steeringInterrupt,
		maxTotalTokens: bridge.maxTotalTokens,
		permissions: options.permissions,
		guardsEnabled: bridge.guardsEnabled,
		duplicateGuardEnabled: bridge.duplicateGuardEnabled,
		failureGuardEnabled: bridge.failureGuardEnabled,
		duplicateToolThreshold: bridge.duplicateToolThreshold,
		toolFailureLoopThreshold: bridge.toolFailureLoopThreshold,
		progressStopEnabled: bridge.progressStopEnabled,
		verifiedStopEnabled: bridge.verifiedStopEnabled,
		proactiveCompactionEnabled: bridge.proactiveCompactionEnabled,
		continuationEnabled: bridge.continuationEnabled,
		rtkProxyEnabled: bridge.rtkProxyEnabled,
		graphicianEnabled: bridge.graphicianEnabled ?? true,
		fffgrepEnabled: bridge.fffgrepEnabled ?? true,
		autoRetryEnabled: bridge.autoRetryEnabled,
		maxRetries: bridge.maxRetries,
		retryBaseDelayMs: bridge.retryBaseDelayMs,
		turnTimeoutMs: bridge.turnTimeoutMs,
		cacheSize: bridge.cacheSize,
		cacheTtlMs: bridge.cacheTtlMs,
		streamOptions: bridge.streamOptions,
		allowedPaths: bridge.allowedPaths,
		allowAllPaths: bridge.allowAllPaths,
		truncation: bridge.truncation,
		onPermissionRequest: options.onPermissionRequest,
		onQuestionRequest: options.onQuestionRequest,
		hooks: options.hooks,
		turnEndCallback: options.onTurnEnd,
		onEvent: options.onEvent,
	};
}
