import type { AgentConfig } from "../../engine/index.ts";

/** Inherit execution settings without inheriting parent identity or callbacks. */
export function createDelegatedConfig(
	parent: AgentConfig,
	child: Pick<
		AgentConfig,
		"model" | "cwd" | "systemPrompt" | "tools" | "onEvent"
	>,
): AgentConfig {
	return {
		baseUrl: parent.baseUrl,
		temperature: parent.temperature,
		maxTokens: parent.maxTokens,
		contextWindowTokens: parent.contextWindowTokens,
		toolExecution: parent.toolExecution,
		maxParallelTools: parent.maxParallelTools,
		permissions: parent.permissions,
		onPermissionRequest: parent.onPermissionRequest,
		allowedPaths: parent.allowedPaths,
		allowAllPaths: parent.allowAllPaths,
		hooks: parent.hooks,
		thinkingLevel: parent.thinkingLevel,
		inferenceMode: parent.inferenceMode,
		executionProfile: parent.executionProfile,
		guardsEnabled: parent.guardsEnabled,
		duplicateGuardEnabled: parent.duplicateGuardEnabled,
		failureGuardEnabled: parent.failureGuardEnabled,
		duplicateToolThreshold: parent.duplicateToolThreshold,
		toolFailureLoopThreshold: parent.toolFailureLoopThreshold,
		progressStopEnabled: parent.progressStopEnabled,
		verifiedStopEnabled: parent.verifiedStopEnabled,
		proactiveCompactionEnabled: parent.proactiveCompactionEnabled,
		proactiveCompactionFraction: parent.proactiveCompactionFraction,
		continuationEnabled: parent.continuationEnabled,
		autoRetryEnabled: parent.autoRetryEnabled,
		maxRetries: parent.maxRetries,
		retryBaseDelayMs: parent.retryBaseDelayMs,
		turnTimeoutMs: parent.turnTimeoutMs,
		streamOptions: parent.streamOptions,
		cacheSize: parent.cacheSize,
		cacheTtlMs: parent.cacheTtlMs,
		rtkProxyEnabled: parent.rtkProxyEnabled,
		webSearch: parent.webSearch,
		truncation: parent.truncation,
		runBudget: parent.runBudget,
		maxTotalTokens: parent.maxTotalTokens,
		runtimeHooksEnabled: parent.runtimeHooksEnabled,
		...child,
	};
}
