/**
 * Streaming callback builder for provider generate() calls.
 *
 * Wraps each streaming event through queueProviderEvent, which chains
 * its settlement so terminal events (text_end, tool_call_end) cannot
 * overtake delta events on the SSE queue.
 *
 * This is a pure builder — it takes a turnId and a queue function and
 * returns a GenerateCallbacks object suitable for LLMBackend.generate().
 */

import type { AgentEvent } from "../../contracts/messages.ts";
import type { GenerateCallbacks } from "../../providers/backend.ts";
import { createAssistantMessage } from "../../providers/messages.ts";
import type { TtsrCoordinator } from "../../rules/ttsr-coordinator.ts";

/** Optional TTSR coordinator for mid-stream rule interception. */
interface BuildCallbacksOptions {
	ttsr?: TtsrCoordinator | undefined;
	isActive?: (() => boolean) | undefined;
}

/**
 * Build streaming callbacks that funnel through the per-request event chain.
 *
 * The queue function is responsible for ordering: SSE deltas are emitted
 * immediately while terminal events retain their settlement promise so
 * message_end/turn_end cannot overtake them.
 *
 * When a TTSR coordinator is provided, deltas are routed through it so
 * rule matches can abort the stream mid-generation.
 */
export function buildStreamingCallbacks(
	turnId: string,
	queueProviderEvent: (event: AgentEvent) => void,
	options?: BuildCallbacksOptions,
): GenerateCallbacks {
	const ttsr = options?.ttsr;
	const isActive = options?.isActive ?? (() => true);
	const emit = (event: AgentEvent) => {
		if (isActive()) queueProviderEvent(event);
	};

	return {
		onDelta: delta => {
			if (!isActive()) return;
			ttsr?.onDelta(delta);
			emit({ type: "text_delta", turnId, delta });
		},
		onThinking: delta => {
			if (!isActive()) return;
			ttsr?.onThinking(delta);
			emit({ type: "thinking_delta", turnId, delta });
		},
		onTextStart: () => emit({ type: "text_start", turnId }),
		onTextEnd: () => emit({ type: "text_end", turnId }),
		onToolCallStart: (toolCallId, toolName, args) => {
			if (!isActive()) return;
			ttsr?.onToolCallStart(toolCallId, toolName, args);
			emit({
				type: "tool_call_start",
				toolCallId,
				toolName,
				args,
			});
		},
		onToolCallDelta: (toolCallId, delta) => {
			if (!isActive()) return;
			ttsr?.onToolCallDelta(toolCallId, delta);
			emit({
				type: "tool_call_delta",
				toolCallId,
				delta,
			});
		},
		onToolCallIdUpdate: (previousToolCallId, toolCallId) =>
			emit({
				type: "tool_call_id_update",
				previousToolCallId,
				toolCallId,
			}),
		// The backend's own coherent mid-stream accumulation. A consumer (e.g.
		// the TUI's Transcript) can apply this wholesale instead of manually
		// reconciling onDelta/onThinking/onToolCallDelta against a prior snapshot.
		onSnapshot: snapshot => {
			// During a pure-reasoning phase (no content or tool calls yet),
			// createAssistantMessage pads empty content to " " so a *final*
			// assistant message stays API-valid — but that padding isn't
			// meaningful for a mid-stream snapshot. Emitting it as a
			// message_update would inject a phantom whitespace content chunk
			// that closes the in-progress thinking chunk, fragmenting one
			// reasoning segment into two.
			if (snapshot.content || snapshot.toolCalls.length) {
				emit({
					type: "message_update",
					turnId,
					message: createAssistantMessage(snapshot.content, snapshot.toolCalls),
				});
			}
			if (snapshot.reasoning) {
				emit({
					type: "message_reasoning_update",
					turnId,
					reasoning: snapshot.reasoning,
				});
			}
		},
	};
}
