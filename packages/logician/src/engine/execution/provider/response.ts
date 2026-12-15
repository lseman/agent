/**
 * Post-LLM response processing.
 *
 * Handles everything after the backend.generate() call returns:
 * - Text tool call fallback parsing
 * - Stop reason mapping
 * - afterProviderResponse hook chain
 * - Output guard check for empty/degenerate responses
 * - Assistant message creation (sanitized arguments)
 * - Event emission (message_start/update/end)
 *
 * Returns a result indicating whether processing succeeded or failed.
 * The runner decides how to handle failures (return finish vs continue).
 */

import type {
	Message,
	StopReason,
	ToolCall,
} from "../../contracts/messages.ts";
import { isProviderRefusal } from "../../guards/refusal-detection.ts";
import {
	createAssistantMessage,
	sanitizeToolCallArguments,
} from "../../providers/messages.ts";
import {
	parseTextToolCalls,
	stripTextToolCalls,
} from "../../providers/text-tool-calls.ts";
import { runCancellableHook } from "../hooks.ts";
import { stopReasonFor } from "../messages.ts";

export type ProcessResponseResult =
	| {
			success: true;
			toolCalls: ToolCall[];
			stopReason: StopReason;
			assistant: Message;
	  }
	| { success: false; errorMessage: string };

import type { TurnContext } from "../phases/types.ts";

/**
 * Process the LLM response: parse, validate, emit events, and return
 * structured data for tool execution.
 *
 * Returns success=false with an errorMessage on error stop reason or
 * output guard abort. The caller decides how to handle the failure.
 */
export async function processProviderResponse(
	ctx: TurnContext,
): Promise<ProcessResponseResult> {
	const {
		turn: { response, turnId },
		registry,
		outputGuard,
		messages,
		newMessages,
		iteration,
		emit,
		config,
	} = ctx;

	// Extract tool calls (with text fallback)
	let toolCalls: ToolCall[] = response?.toolCalls ?? [];
	let assistantContent = response?.content ?? "";

	if (toolCalls.length === 0 && response?.content) {
		const textCalls = parseTextToolCalls(response.content, (name: string) =>
			registry.has(name),
		);
		if (textCalls.length > 0) {
			toolCalls = textCalls;
			assistantContent = stripTextToolCalls(response.content);
		}
	}
	// Detect provider safety/content-policy refusals. Refusal messages
	// carry no useful dialogue — they are terminal rejections. Mark them
	// so the history layer can strip them from replay context.
	const refusal = response?.refusal;
	if (isProviderRefusal(assistantContent, refusal)) {
		const refusalAssistant = createAssistantMessage(assistantContent, []);
		(refusalAssistant as unknown as Record<string, unknown>).details = {
			refusal: true,
		};
		messages.push(refusalAssistant);
		newMessages.push(refusalAssistant);

		await emit({ type: "message_start", turnId, role: "assistant" });
		await emit({ type: "message_update", turnId, message: refusalAssistant });
		await emit({ type: "message_end", turnId, message: refusalAssistant });

		return {
			success: false,
			errorMessage: refusal || "Model refused to answer",
		};
	}

	const rawStopReason =
		(response?.stopReason as "stop" | "length" | "error") ?? "stop";
	const stopReason = stopReasonFor(rawStopReason, toolCalls);

	// afterProviderResponse hook
	if (config.hooks?.afterProviderResponse)
		await runCancellableHook(
			"after provider response",
			config.signal,
			hookSignal =>
				config.hooks?.afterProviderResponse?.(
					{
						model: config.model ?? "",
						content: assistantContent,
						toolCallCount: toolCalls.length,
						stopReason,
						usageTokens: response?.usage?.totalTokens,
						iteration,
					},
					hookSignal,
				),
		);
	if (config.signal?.aborted)
		return {
			success: false,
			errorMessage: "Operation aborted",
		};

	// Output guard: check for empty/degenerate responses
	if (outputGuard) {
		const guardCheck = outputGuard.checkResponse(
			assistantContent || null,
			toolCalls.length,
		);
		if (guardCheck.action === "abort") {
			const message = guardCheck.message ?? "Model returned empty response.";
			await emit({ type: "error", message });
			return {
				success: false,
				errorMessage: message,
			};
		}
	}

	// Create assistant message with sanitized arguments
	const assistant = createAssistantMessage(
		assistantContent,
		sanitizeToolCallArguments(toolCalls),
	);
	messages.push(assistant);
	newMessages.push(assistant);

	await emit({ type: "message_start", turnId, role: "assistant" });
	await emit({ type: "message_update", turnId, message: assistant });
	await emit({ type: "message_end", turnId, message: assistant });

	if (rawStopReason === "error") {
		const errorMessage = response?.errorMessage ?? "Model request failed";
		await emit({ type: "error", message: errorMessage });
		await emit({
			type: "turn_end",
			turnId,
			stopReason,
			message: assistant,
			toolResults: [],
		});
		return {
			success: false,
			errorMessage,
		};
	}

	return {
		success: true,
		toolCalls,
		stopReason,
		assistant,
	};
}
