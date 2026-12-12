/**
 * One provider request, with retry/compaction handling.
 *
 * Builds the request (hooks for headers/timeout/retries/cache/metadata,
 * adaptive inference mode selection, `beforeProviderPayload`), calls
 * `backend.generate()`, and on failure consults the OutputGuard to decide
 * whether to retry, compact-then-retry, or give up. Owns the inner
 * `while (true)` retry loop so the caller only sees a response or a
 * terminal outcome.
 */

import type { AgentSettings } from "../../configuration/agent-settings.ts";
import { toMessages } from "../../context/compaction/engine/index.ts";
import { getInferenceMode } from "../../contracts/config.ts";
import type { RunOutcomeStatus } from "../../contracts/execution-policy.ts";
import type {
	AgentEventSink,
	AgentMessage,
	CompactableMessage,
	Message,
} from "../../contracts/messages.ts";
import type { OutputGuard } from "../../guards/output-guard.ts";
import { filterProviderReplayMessages } from "../../guards/refusal-detection.ts";
import { CancellationScope } from "../../lifecycle/cancellation-scope.ts";
import type { InterventionInput } from "../../policy/intervention-controller.ts";
import type { LLMBackend } from "../../providers/backend.ts";
import { convertToChatFormat } from "../../providers/messages.ts";
import {
	AbortTtsrMatch,
	type TtsrCoordinator,
} from "../../rules/ttsr-coordinator.ts";
import type { AgentLoopConfig } from "../config.ts";
import { compactLoopContext } from "../context/compaction.ts";
import {
	type PrefixDivergence,
	PrefixStabilityTracker,
} from "../context/prefix-stability.ts";
import { EventDelivery } from "../events/delivery.ts";
import { runCancellableHook } from "../hooks.ts";
import { applyHeaderPatch, withSystemPrompt } from "../messages.ts";
import { selectAdaptiveMode } from "../policy/adaptive-mode.ts";
import { buildProviderRequestOptions } from "./options.ts";
import { buildStreamingCallbacks } from "./streaming.ts";

export interface ProviderTurnState {
	/** Last emitted adaptive-mode selection key, so repeats don't re-emit `inference_mode_selected`. */
	lastAdaptiveSelection: string;
	/** Prompt-prefix stability across this run's provider requests. */
	prefixStability: PrefixStabilityTracker;
}

export function createProviderTurnState(): ProviderTurnState {
	return {
		lastAdaptiveSelection: "",
		prefixStability: new PrefixStabilityTracker(),
	};
}

interface ProviderTurnOutcome {
	status: Extract<RunOutcomeStatus, "cancelled" | "failed">;
	summary?: string | undefined;
	source: "runtime";
}

export type ProviderTurnResult =
	| {
			kind: "response";
			response: Awaited<ReturnType<LLMBackend["generate"]>>;
			messages: Message[];
			contextWasCompacted: boolean;
			/** How this request's payload prefix compared to the previous one. */
			prefixStability?: PrefixDivergence | undefined;
	  }
	| { kind: "finish"; outcome: ProviderTurnOutcome };

/**
 * The subset of RunAgentLoopConfig this module needs. Declared locally
 * (rather than importing RunAgentLoopConfig from core/agent-loop-runner.ts)
 * to avoid a core <-> loop import cycle, since the runner imports this module.
 */
type ProviderTurnConfig = AgentLoopConfig;

export interface RequestAssistantTurnInput {
	state: ProviderTurnState;
	messages: Message[];
	/**
	 * Request-scoped rendering of `messages` (e.g. with transient
	 * transformContext output like memory-retrieval context spliced in). Used
	 * only to build this one outgoing payload — never persisted, never
	 * compacted. Falls back to `messages` when absent.
	 */
	presentationMessages?: Message[] | undefined;
	config: ProviderTurnConfig;
	settings: AgentSettings;
	registry: { toToolDefinitions(): Record<string, unknown>[] };
	toolChoice?: string | undefined;
	outputGuard: OutputGuard | null | undefined;
	/** TTSR coordinator for mid-stream rule interception. */
	ttsrCoordinator: TtsrCoordinator | undefined;
	turnId: string;
	iteration: number;
	adaptiveObjective: string;
	performedToolWork: boolean;
	toolFailures: number;
	contextWasCompacted: boolean;
	convertToLlm: (messages: AgentMessage[]) => Message[];
	emit: AgentEventSink;
	intervene: (input: InterventionInput) => Promise<void> | void;
	isSteeringInterrupt: (signal: AbortSignal | undefined) => boolean;
	steeringInterruptSummary: string;
	onCompacted: (messages: AgentMessage[]) => void;
}

/**
 * Run the provider-request retry loop for one turn. On success, returns the
 * response and the (possibly compacted) messages array. On an unrecoverable
 * error — cancellation, guard abort, or a compaction that couldn't shrink
 * the transcript — returns a terminal outcome for the caller to `finish()`.
 */
export async function requestAssistantTurn(
	input: RequestAssistantTurnInput,
): Promise<ProviderTurnResult> {
	const { config, state } = input;
	let messages = input.messages;
	// Only valid for the first attempt — built from the pre-compaction canonical
	// array, so a retry after compact_then_retry must fall back to the (now
	// compacted) canonical `messages` instead of this now-stale rendering.
	let presentationMessages = input.presentationMessages;
	let contextWasCompacted = input.contextWasCompacted;
	let activeRetryAttempt = 0;
	// Resolved once per turn: the registry is fixed for the duration of the
	// turn, and the same definitions feed both the request options and the
	// prefix-stability digest below.
	const toolDefinitions = input.registry.toToolDefinitions();

	const cancelledOutcome = async (): Promise<ProviderTurnResult> => {
		const steeringInterrupt = input.isSteeringInterrupt(config.signal);
		if (!steeringInterrupt)
			await input.emit({ type: "error", message: "Operation aborted" });
		return {
			kind: "finish",
			outcome: {
				status: "cancelled",
				summary: steeringInterrupt
					? input.steeringInterruptSummary
					: "Operation aborted",
				source: "runtime",
			},
		};
	};

	while (true) {
		if (config.signal?.aborted) return cancelledOutcome();
		const deliveryAbort = new AbortController();
		const providerEvents = new EventDelivery(input.emit, error =>
			deliveryAbort.abort(error),
		);
		const llmMessages = input.convertToLlm(
			(presentationMessages ?? messages) as AgentMessage[],
		);
		// Strip provider refusal messages from replay context — they carry no
		// useful dialogue and pollute future turns with safety metadata.
		const filteredLlmMessages = filterProviderReplayMessages(llmMessages);
		const chatMessages = convertToChatFormat(filteredLlmMessages);
		// Record this request's prefix against the previous one before it
		// goes out — the report rides back on the response result.
		const prefixStability = state.prefixStability.record(
			chatMessages,
			toolDefinitions,
		);

		let requestHeaders = config.streamOptions?.headers;
		let requestTimeoutMs =
			config.streamOptions?.timeoutMs ?? config.turnTimeoutMs;
		let requestMaxRetries =
			config.streamOptions?.maxRetries ?? config.maxRetries ?? 3;
		let requestCacheRetention = config.streamOptions?.cacheRetention;
		let requestMetadata = config.streamOptions?.metadata;

		// Wire the TTSR coordinator into streaming callbacks and abort signal.
		const ttsr = input.ttsrCoordinator;
		const ttsrSignal = ttsr?.signal;

		{
			const result = config.hooks?.beforeProviderRequest
				? await runCancellableHook(
						"before provider request",
						config.signal,
						hookSignal =>
							config.hooks?.beforeProviderRequest?.(
								{
									model: config.model ?? "",
									sessionId: config.hookSessionId ?? "",
									iteration: input.iteration,
									streamOptions: config.streamOptions ?? {},
								},
								hookSignal,
							),
					)
				: undefined;
			if (result?.headers !== undefined) {
				requestHeaders = applyHeaderPatch(requestHeaders, result.headers);
			}
			if (result?.timeoutMs !== undefined) requestTimeoutMs = result.timeoutMs;
			if (result?.maxRetries !== undefined)
				requestMaxRetries = result.maxRetries;
			if (result?.cacheRetention !== undefined)
				requestCacheRetention = result.cacheRetention;
			if (result?.metadata !== undefined) requestMetadata = result.metadata;
		}

		if (config.signal?.aborted) return cancelledOutcome();

		// Payload hook must receive the backend's transport-ready payload.
		// Building a parallel camelCase payload here used to replace fields
		// such as `stream` and `max_tokens`, silently disabling SSE.

		try {
			// Resolve inference mode params — they override individual config values.
			const adaptiveDecision =
				input.settings.inferenceMode === "auto"
					? selectAdaptiveMode({
							objective: input.adaptiveObjective,
							performedToolWork: input.performedToolWork,
							toolFailures: input.toolFailures,
						})
					: undefined;
			const effectiveMode =
				adaptiveDecision?.mode ?? input.settings.inferenceMode;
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
			const modeDef = effectiveMode
				? getInferenceMode(effectiveMode)
				: undefined;

			const requestOptions = buildProviderRequestOptions({
				toolDefinitions,
				settings: input.settings,
				config,
				requestHeaders: requestHeaders as Record<string, string>,
				requestTimeoutMs: requestTimeoutMs as number,
				requestMaxRetries: requestMaxRetries as number,
				requestCacheRetention,
				requestMetadata,
				modeDef,
				signal: config.signal
					? ttsrSignal
						? AbortSignal.any([config.signal, ttsrSignal])
						: config.signal
					: ttsrSignal,
				payloadHook: config.hooks?.beforeProviderPayload,
			});
			requestOptions.toolChoice = input.toolChoice;
			const scope = new CancellationScope({
				operation: "provider request",
				parent: requestOptions.signal
					? AbortSignal.any([requestOptions.signal, deliveryAbort.signal])
					: deliveryAbort.signal,
			});
			let streamOpen = true;
			requestOptions.signal = scope.signal;
			requestOptions.callbacks = buildStreamingCallbacks(
				input.turnId,
				providerEvents.push,
				{ ttsr, isActive: () => streamOpen && !scope.signal.aborted },
			);
			let response: Awaited<ReturnType<LLMBackend["generate"]>>;
			try {
				response = await scope.run(() =>
					config.backend.generate(chatMessages, requestOptions),
				);
			} finally {
				streamOpen = false;
			}
			await providerEvents.drain();
			if (activeRetryAttempt > 0) {
				await input.emit({
					type: "agent_retry_end",
					attempt: activeRetryAttempt,
					success: true,
				});
			}
			return {
				kind: "response",
				response,
				messages,
				contextWasCompacted,
				prefixStability,
			};
		} catch (llmError) {
			// Host delivery failures are not provider failures. Drain on every
			// exit, and let a sink rejection propagate without retrying inference.
			await providerEvents.drain();
			// ── TTSR abort ───────────────────────────────────────────────
			if (llmError instanceof AbortTtsrMatch) {
				// Truncate history at the assistant message and inject the rule.
				const injection = ttsr?.getInjectionContent();
				if (injection) {
					// Find the assistant message index to truncate before it.
					const assistantIndex = messages.length - 1;
					// Discard mode: remove the assistant message that triggered the abort.
					if (ttsr?.getSettings()?.contextMode === "discard") {
						messages.splice(assistantIndex, 1);
					}
					// Inject the rule content as a system message.
					messages.push({
						role: "system",
						content: injection.content,
						timestamp: Date.now(),
					});
					ttsr?.markInjected(injection.rules);
					await input.emit({
						type: "guard_triggered",
						guard: "loop_detected",
						message: `TTSR injected: ${injection.rules.map(r => r.name).join(", ")}`,
						iteration: input.iteration,
					});
				}

				// Reset the coordinator for the retry.
				ttsr?.release();

				// Retry with the truncated + injected messages.
				presentationMessages = undefined;
				continue;
			}

			// Cancellation wins over provider error classification. Some provider
			// clients replace an AbortSignal cancellation with a generic Error;
			// sending that through OutputGuard would create a fake retry.
			const cancelled =
				config.signal?.aborted ||
				(llmError instanceof Error && llmError.name === "AbortError");
			if (cancelled) return cancelledOutcome();

			const guardResult = input.outputGuard?.handleError(llmError);

			if (!guardResult || guardResult.action === "abort") {
				await input.emit({
					type: "error",
					message: guardResult?.message ?? String(llmError),
					error: llmError,
				});
				if (!cancelled && activeRetryAttempt > 0) {
					await input.emit({
						type: "agent_retry_end",
						attempt: guardResult?.attempt ?? activeRetryAttempt,
						success: false,
					});
				}
				return {
					kind: "finish",
					outcome: {
						status: "failed",
						summary: guardResult?.message ?? String(llmError),
						source: "runtime",
					},
				};
			}

			activeRetryAttempt = guardResult.attempt ?? activeRetryAttempt + 1;
			// Emit retry start event (OutputGuard handles error classification,
			// loop runner emits the event to avoid duplicates).
			await input.emit({
				type: "agent_retry_start",
				attempt: activeRetryAttempt,
				maxRetries: guardResult.maxRetries ?? 3,
				delayMs: undefined,
				error: guardResult.message ?? String(llmError),
			});
			await input.intervene({
				kind: "retry",
				cause: guardResult.action,
				detector: "provider_error_guard",
				message: guardResult.message ?? String(llmError),
				iteration: input.iteration,
				counters: { attempt: activeRetryAttempt },
				limits: { maxRetries: guardResult.maxRetries ?? 3 },
			});

			if (guardResult.action === "compact_then_retry") {
				const compacted = await compactLoopContext(
					config,
					messages as CompactableMessage[],
					{
						triggerTokens: 0,
						targetTokens: config.contextWindowTokens
							? Math.floor(config.contextWindowTokens * 0.75)
							: undefined,
					},
				);
				if (config.signal?.aborted) return cancelledOutcome();
				if (!compacted.changed) {
					await input.emit({
						type: "agent_retry_end",
						attempt: activeRetryAttempt,
						success: false,
					});
					await input.emit({
						type: "error",
						message:
							"Context compaction could not reduce the active transcript.",
					});
					return {
						kind: "finish",
						outcome: {
							status: "failed",
							summary:
								"Context compaction could not reduce the active transcript.",
							source: "runtime",
						},
					};
				}
				const systemPrompt = messages.find(
					message => message.role === "system",
				)?.content;
				messages = withSystemPrompt(
					systemPrompt ?? config.systemPrompt,
					toMessages(compacted.messages),
				);
				input.onCompacted(messages as AgentMessage[]);
				// Stale now — it was rendered from the pre-compaction canonical
				// array. The retry must send the compacted canonical messages.
				presentationMessages = undefined;
				contextWasCompacted = true;
				await config.onContextCompacted?.(messages);
				await input.emit({
					type: "context_update",
					tokens: compacted.tokensAfter,
					maxTokens: config.contextWindowTokens,
					compacted: true,
				});
				await input.intervene({
					kind: "compaction",
					cause: "context_full",
					detector: "provider_retry",
					message: `Context compacted from ${compacted.tokensBefore} to ${compacted.tokensAfter} tokens before retrying.`,
					iteration: input.iteration,
					counters: {
						tokensBefore: compacted.tokensBefore,
						tokensAfter: compacted.tokensAfter,
					},
				});
			}
		}
	}
}
