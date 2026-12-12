/**
 * Provider request options builder.
 *
 * Assembles the GenerateOptions object for LLMBackend.generate() by
 * composing inference mode parameters, agent settings, config overrides,
 * and hook-mutated request metadata (headers, timeout, retries, etc.).
 */

import type { AgentSettings } from "../../configuration/agent-settings.ts";
import { resolveModelMaxTokens } from "../../configuration/models.ts";
import type {
	InferenceModeDef,
	ThinkingLevel,
} from "../../contracts/config.ts";
import type { AgentHooks } from "../../contracts/messages.ts";
import type { GenerateOptions } from "../../providers/backend.ts";
import type { AgentLoopConfig } from "../config.ts";
import { runCancellableHook } from "../hooks.ts";

export interface ProviderOptionsContext {
	toolDefinitions: Record<string, unknown>[];
	settings: AgentSettings;
	config: Pick<
		AgentLoopConfig,
		"maxTokens" | "model" | "models" | "temperature"
	>;
	requestHeaders: Record<string, string>;
	requestTimeoutMs: number;
	requestMaxRetries: number;
	requestCacheRetention: string | undefined;
	requestMetadata: Record<string, unknown> | undefined;
	modeDef: InferenceModeDef | undefined;
	signal?: AbortSignal | undefined;
	payloadHook: AgentHooks["beforeProviderPayload"] | undefined;
}

/**
 * Build the GenerateOptions object from the full request context.
 *
 * Handles inference mode parameter resolution: when the mode requests
 * provider defaults (e.g., "none"), all sampling params are omitted so
 * the provider uses its built-in defaults. Otherwise, mode params take
 * precedence over config-level overrides.
 */
export function buildProviderRequestOptions(
	ctx: ProviderOptionsContext,
): GenerateOptions {
	const {
		toolDefinitions,
		settings,
		config,
		requestHeaders,
		requestTimeoutMs,
		requestMaxRetries,
		requestCacheRetention,
		requestMetadata,
		modeDef,
		signal,
		payloadHook,
	} = ctx;

	const useProviderDefaults = modeDef?.useProviderDefaults ?? false;
	const modeParams = useProviderDefaults ? undefined : modeDef?.params;
	const effectiveTemp = modeParams?.temperature ?? config.temperature;

	const options: GenerateOptions = {
		tools: toolDefinitions,
		...(effectiveTemp !== undefined && { temperature: effectiveTemp }),
		maxTokens:
			resolveModelMaxTokens(config.models, config.model, config.maxTokens) ??
			4096,
		...(modeParams?.top_p !== undefined && { topP: modeParams.top_p }),
		...(modeParams?.top_k !== undefined && { topK: modeParams.top_k }),
		...(modeParams?.min_p !== undefined && { minP: modeParams.min_p }),
		...(modeParams?.presence_penalty !== undefined && {
			presencePenalty: modeParams.presence_penalty,
		}),
		...(modeParams?.repetition_penalty !== undefined && {
			repetitionPenalty: modeParams.repetition_penalty,
		}),
		signal,
		thinkingLevel: settings.thinkingLevel as ThinkingLevel,
		callbacks: undefined, // set by caller via buildStreamingCallbacks
		headers: requestHeaders,
		timeoutMs: requestTimeoutMs,
		maxRetries: requestMaxRetries,
		cacheRetention: requestCacheRetention,
		metadata: requestMetadata,
		transformPayload: async basePayload => {
			signal?.throwIfAborted();
			const result = payloadHook
				? await runCancellableHook(
						"before provider payload",
						signal,
						hookSignal =>
							payloadHook(
								{ model: config.model ?? "", payload: basePayload },
								hookSignal,
							),
					)
				: undefined;
			signal?.throwIfAborted();
			return result?.payload ?? basePayload;
		},
	};

	return options;
}
