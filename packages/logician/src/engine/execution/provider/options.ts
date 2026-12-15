import { resolveModelMaxTokens } from "../../configuration/models.ts";
import {
	getInferenceMode,
	type ThinkingLevel,
} from "../../contracts/config.ts";
import type { GenerateOptions } from "../../providers/backend.ts";
import { runCancellableHook } from "../hooks.ts";
import { applyHeaderPatch } from "../messages.ts";
import type { TurnContext } from "../phases/types.ts";
import { selectAdaptiveMode } from "../policy/adaptive-mode.ts";

export async function buildProviderRequestOptions(
	input: TurnContext,
	toolDefinitions: Record<string, unknown>[],
	signal: AbortSignal,
): Promise<GenerateOptions> {
	const { config, settings, providerTurnState: state } = input;
	const stream = config.streamOptions;
	const payloadHook = config.hooks?.beforeProviderPayload;
	const before = config.hooks?.beforeProviderRequest;
	const patch = before
		? await runCancellableHook(
				"before provider request",
				config.signal,
				hookSignal =>
					before(
						{
							model: config.model ?? "",
							sessionId: config.hookSessionId ?? "",
							iteration: input.iteration,
							streamOptions: stream ?? {},
						},
						hookSignal,
					),
			)
		: undefined;
	const adaptiveDecision =
		input.settings.inferenceMode === "auto"
			? selectAdaptiveMode({
					objective: input.adaptiveObjective,
					performedToolWork: input.performedToolWork,
					toolFailures: input.toolFailures,
				})
			: undefined;
	const effectiveMode = adaptiveDecision?.mode ?? input.settings.inferenceMode;
	if (adaptiveDecision) {
		const selectionKey = `${adaptiveDecision.mode}:${adaptiveDecision.reason}`;
		if (selectionKey !== state.lastAdaptiveSelection) {
			state.lastAdaptiveSelection = selectionKey;
			await input.emit({
				type: "inference_mode_selected",
				configuredMode: "auto",
				effectiveMode: adaptiveDecision.mode,
				reason: adaptiveDecision.reason,
			});
		}
	}
	const modeDef = effectiveMode ? getInferenceMode(effectiveMode) : undefined;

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
		toolChoice: input.turn.toolChoice,
		headers:
			patch?.headers !== undefined
				? applyHeaderPatch(stream?.headers, patch.headers)
				: stream?.headers,
		timeoutMs: patch?.timeoutMs ?? stream?.timeoutMs ?? config.turnTimeoutMs,
		maxRetries:
			patch?.maxRetries ?? stream?.maxRetries ?? config.maxRetries ?? 3,
		cacheRetention: patch?.cacheRetention ?? stream?.cacheRetention,
		metadata: patch?.metadata ?? stream?.metadata,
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
