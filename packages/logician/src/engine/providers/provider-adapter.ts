import type { ThinkingFormat, ThinkingLevel } from "../contracts/config.ts";

export interface ProviderRequestContext {
	toolChoice?: string | undefined;
	model: string;
	messages: Record<string, unknown>[];
	tools?: Record<string, unknown>[] | undefined;
	temperature: number;
	maxTokens: number;
	topP?: number | undefined;
	topK?: number | undefined;
	minP?: number | undefined;
	presencePenalty?: number | undefined;
	repetitionPenalty?: number | undefined;
	stop?: string[] | undefined;
	thinkingLevel: ThinkingLevel;
	thinkingFormat?: ThinkingFormat | undefined;
	/** Provider cache retention hint (e.g. "in_memory", "25h") — forwarded to
	 *  providers whose wire format accepts it; the provider validates values. */
	cacheRetention?: string | undefined;
}

/**
 * Provider-specific request semantics behind one transport seam. Response
 * decoding is identified explicitly so incompatible protocols cannot be
 * accidentally fed through the chat-completions parser.
 */
export interface ProviderAdapter {
	readonly id: string;
	readonly streamProtocol: "openai-chat-sse";
	endpoint(baseUrl: string): string;
	buildPayload(context: ProviderRequestContext): Record<string, unknown>;
}

/** Host roots and versioned API roots share one normalized chat endpoint. */
export function chatCompletionsEndpoint(baseUrl: string): string {
	const root = baseUrl.replace(/\/+$/, "");
	return `${root}${root.endsWith("/v1") ? "" : "/v1"}/chat/completions`;
}

export class OpenAIChatCompletionsAdapter implements ProviderAdapter {
	readonly id = "openai-chat-completions";
	readonly streamProtocol = "openai-chat-sse" as const;

	endpoint(baseUrl: string): string {
		return chatCompletionsEndpoint(baseUrl);
	}

	buildPayload(context: ProviderRequestContext): Record<string, unknown> {
		const body: Record<string, unknown> = {
			model: context.model,
			messages: context.messages,
			temperature: context.temperature,
			max_tokens: context.maxTokens,
			stream: true,
			stream_options: { include_usage: true },
			cache_prompt: true,
			...(context.stop && { stop: context.stop }),
			...(context.topP !== undefined && { top_p: context.topP }),
			...(context.topK !== undefined && { top_k: context.topK }),
			...(context.minP !== undefined && { min_p: context.minP }),
			...(context.presencePenalty !== undefined && {
				presence_penalty: context.presencePenalty,
			}),
			...(context.repetitionPenalty !== undefined && {
				repetition_penalty: context.repetitionPenalty,
			}),
			...(context.cacheRetention !== undefined && {
				prompt_cache_retention: context.cacheRetention,
			}),
			...(context.tools?.length && { tools: context.tools }),
			...(context.toolChoice !== undefined && {
				tool_choice: ["auto", "none", "required"].includes(context.toolChoice)
					? context.toolChoice
					: { type: "function", function: { name: context.toolChoice } },
			}),
		};

		if (context.thinkingFormat === "qwen") {
			body.enable_thinking = context.thinkingLevel !== "off";
			if (context.thinkingLevel !== "off")
				body.reasoning_effort = context.thinkingLevel;
		} else if (context.thinkingFormat === "qwen-chat-template") {
			body.chat_template_kwargs = {
				enable_thinking: context.thinkingLevel !== "off",
				preserve_thinking: true,
			};
		} else if (context.thinkingLevel !== "off") {
			body.reasoning_effort = context.thinkingLevel;
		}

		return body;
	}
}
