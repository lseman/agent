import { channel } from "node:diagnostics_channel";

import type { AgentMessage } from "../../contracts/messages.ts";
import { OutputGuard } from "../../guards/output-guard.ts";
import { filterProviderReplayMessages } from "../../guards/refusal-detection.ts";
import { CancellationScope } from "../../lifecycle/cancellation-scope.ts";
import { checkBudget } from "../../policy/exit-path.ts";

import { convertToChatFormat, convertToLlm } from "../../providers/messages.ts";
import { PrefixStabilityTracker } from "../context/prefix-stability.ts";
import { EventDelivery } from "../events/delivery.ts";
import { runCancellableHook } from "../hooks.ts";
import { compactTurnContext } from "../phases/context.ts";

import {
	budgetExhaustedOutcome,
	checkProviderBudget,
	checkRunAbort,
	recordBudgetExhaustion,
} from "../phases/outcomes.ts";
import { intervene } from "../phases/support.ts";
import {
	CONTINUE,
	type PhaseOutcome,
	type TurnContext,
} from "../phases/types.ts";
import { buildProviderRequestOptions } from "./options.ts";
import { buildStreamingCallbacks } from "./streaming.ts";

const toolChannel = channel("logician.agent.tools");
export interface ProviderTurnState {
	visibleTools?: Set<string>;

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

async function renderMessages(ctx: TurnContext) {
	const { config, messages, iteration } = ctx;
	const transform = config.hooks?.transformContext;
	const result = transform
		? await runCancellableHook("transform context", config.signal, signal =>
				transform(
					{ messages: messages as AgentMessage[], iteration, signal },
					signal,
				),
			)
		: undefined;
	return (result?.messages ?? messages) as AgentMessage[];
}

async function generateAttempt(
	ctx: TurnContext,
	presentation: AgentMessage[],
	toolDefinitions: Record<string, unknown>[],
) {
	const {
		config,
		emit,
		turn,
		providerTurnState: state,
		ttsrCoordinator: ttsr,
	} = ctx;
	const messages = (config.convertToLlm ?? convertToLlm)(presentation);
	const chat = convertToChatFormat(filterProviderReplayMessages(messages));
	turn.prefixStability = state.prefixStability.record(chat, toolDefinitions);
	const deliveryAbort = new AbortController();
	const events = new EventDelivery(emit, error => deliveryAbort.abort(error));
	const signals = [deliveryAbort.signal];
	if (config.signal) signals.push(config.signal);
	if (ttsr) signals.push(ttsr.signal);
	const parent = AbortSignal.any(signals);
	const options = await buildProviderRequestOptions(
		ctx,
		toolDefinitions,
		parent,
	);
	if (config.signal?.aborted) return { error: config.signal.reason };
	const scope = new CancellationScope({
		operation: "provider request",
		parent,
	});
	let open = true;
	options.signal = scope.signal;
	options.callbacks = buildStreamingCallbacks(turn.turnId, events.push, {
		ttsr,
		isActive: () => open && !scope.signal.aborted,
	});

	try {
		const response = await scope.run(() =>
			config.backend.generate(chat, options),
		);
		return { response };
	} catch (error) {
		return { error };
	} finally {
		open = false;
		// Delivery failures belong to the host and must never retry inference.
		await events.drain();
	}
}

/** One loop owns every additional backend call. The phase list charges the first. */
export async function requestAssistantTurn(
	ctx: TurnContext,
	toolDefinitions: Record<string, unknown>[],
): Promise<PhaseOutcome> {
	const {
		config,
		turn,
		emit,
		providerTurnState: state,
		ttsrCoordinator: ttsr,
	} = ctx;
	if (toolChannel.hasSubscribers) {
		const previous = state.visibleTools ?? new Set<string>();
		const current = new Set(
			toolDefinitions.map(def => (def.function as { name: string }).name),
		);
		const added = [...current].filter(name => !previous.has(name));
		const removed = [...previous].filter(name => !current.has(name));
		if (added.length || removed.length)
			toolChannel.publish({ turnId: turn.turnId, added, removed });
		state.visibleTools = current;
	}

	const limit =
		ctx.outputGuard?.emptyResponseLimit ??
		OutputGuard.defaultEmptyResponseLimit;
	let blanks = 0;
	let retry = 0;
	let presentation: AgentMessage[] | undefined;
	while (true) {
		if (config.signal?.aborted) return checkRunAbort(ctx);
		presentation ??= await renderMessages(ctx);
		if (config.signal?.aborted) return checkRunAbort(ctx);
		const result = await generateAttempt(ctx, presentation, toolDefinitions);
		if ("error" in result) {
			const { error } = result;
			if (retry)
				await emit({ type: "agent_retry_end", attempt: retry, success: false });
			if (config.signal?.aborted) return checkRunAbort(ctx);
			if (ttsr?.isAborting) {
				const injection = ttsr.getInjectionContent();
				ttsr.release();
				if (injection) {
					const budget = await checkProviderBudget(ctx);
					if (budget.kind !== "continue") return budget;
					// The interrupted response has never been added to the transcript.
					ctx.messages.push({
						role: "system",
						content: injection.content,
						timestamp: Date.now(),
					});
					ttsr.markInjected(injection.rules);
					await emit({
						type: "guard_triggered",
						guard: "loop_detected",
						message: `TTSR injected: ${injection.rules.map(rule => rule.name).join(", ")}`,
						iteration: ctx.iteration,
					});
					presentation = undefined;
					retry = 0;
					continue;
				}
			}
			if (error instanceof Error && error.name === "AbortError") {
				await emit({ type: "error", message: "Operation aborted" });
				return {
					kind: "finish",
					status: "cancelled",
					summary: "Operation aborted",
					source: "runtime",
				};
			}
			const guard = ctx.outputGuard?.handleError(error);
			const message = guard?.message ?? String(error);
			if (!guard || guard.action === "abort") {
				await emit({ type: "error", message, error });
				return {
					kind: "finish",
					status: "failed",
					summary: message,
					source: "runtime",
				};
			}
			const budget = await checkProviderBudget(ctx);
			if (budget.kind !== "continue") return budget;
			retry = guard.attempt ?? retry + 1;
			const maxRetries = guard.maxRetries ?? 3;
			await emit({
				type: "agent_retry_start",
				attempt: retry,
				maxRetries,
				delayMs: undefined,
				error: message,
			});
			await intervene(ctx, {
				kind: "retry",
				cause: guard.action,
				detector: "provider_error_guard",
				message,
				iteration: ctx.iteration,
				counters: { attempt: retry },
				limits: { maxRetries },
			});
			if (guard.action === "compact_then_retry") {
				const outcome = await compactTurnContext(ctx, "context_full");
				if (outcome.kind !== "continue") {
					await emit({
						type: "agent_retry_end",
						attempt: retry,
						success: false,
					});
					return outcome;
				}
				presentation = undefined;
			}
			continue;
		}
		const { response } = result;
		const tokens = checkBudget(
			ctx.runBudget,
			"tokens",
			response.usage?.totalTokens ?? 0,
		);
		const blank =
			response.stopReason === "stop" &&
			!response.refusal &&
			!response.content?.trim() &&
			!response.toolCalls?.length;
		if (retry)
			await emit({
				type: "agent_retry_end",
				attempt: retry,
				success: tokens.allowed && !blank,
			});
		if (!tokens.allowed) {
			await recordBudgetExhaustion(ctx, tokens);
			return budgetExhaustedOutcome(tokens);
		}
		if (!blank) {
			turn.response = response;
			return CONTINUE;
		}
		if (++blanks >= limit) {
			const summary = `Model returned ${blanks} consecutive empty responses.`;
			await emit({ type: "error", message: summary });
			return { kind: "finish", status: "failed", summary, source: "runtime" };
		}
		const budget = await checkProviderBudget(ctx);
		if (budget.kind !== "continue") return budget;
		retry = blanks;
		await emit({
			type: "agent_retry_start",
			attempt: retry,
			maxRetries: limit - 1,
			delayMs: 0,
			error: "Model returned an empty response.",
		});
		presentation = undefined;
	}
}
