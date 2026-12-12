import { DIM_OFF, DIM_ON } from "../constants.ts";
import type { CompactableMessage, SerializeOptions } from "../types.ts";
import { elideDataUrls, stripDimMarkers } from "./normalization.ts";

// ============================================================================
// Constants
// ============================================================================

/** Default per-tool-result character cap in serialized history. */
export const TOOL_RESULT_MAX_CHARS = 2000;

/** Default char cap across one tool call's full argument list. */
export const TOOL_CALL_MAX_CHARS = 2000;

/** Default fraction of truncation budget spent on head. */
export const TRUNCATE_HEAD_RATIO = 0.6;

// ============================================================================
// Message Serialization
// ============================================================================

/**
 * Normalize an OpenAI-shaped chat message (the shape Logician's loop keeps:
 * string `content`, assistant `tool_calls`, `tool` results with
 * `tool_call_id`) into the block shape the serializer and digest read
 * (content blocks, `toolCall` blocks, `toolResult` with `toolCallId`).
 * Messages already in block shape pass through unchanged.
 */
export function toBlockShape(message: CompactableMessage): CompactableMessage {
	const msg = message as CompactableMessage & {
		tool_calls?: Array<{ id?: string; name?: string; arguments?: unknown }>;
		tool_call_id?: string;
	};
	if (msg.role === "tool") {
		const toolCallId = msg.toolCallId ?? msg.tool_call_id;
		return {
			...msg,
			role: "toolResult",
			...(toolCallId ? { toolCallId } : {}),
			content:
				typeof msg.content === "string"
					? [{ type: "text", text: msg.content }]
					: (msg.content ?? []),
		};
	}
	if (msg.role === "assistant" && !Array.isArray(msg.content)) {
		const blocks: unknown[] = [];
		if (typeof msg.content === "string" && msg.content.trim()) {
			blocks.push({ type: "text", text: msg.content });
		}
		for (const call of msg.tool_calls ?? []) {
			let args: unknown = call.arguments;
			if (typeof args === "string") {
				try {
					args = JSON.parse(args);
				} catch {
					// Keep the raw string when it isn't JSON.
				}
			}
			blocks.push({
				type: "toolCall",
				id: call.id,
				name: call.name,
				arguments: args,
			});
		}
		return { ...msg, content: blocks };
	}
	return msg;
}

/** Serialize conversation messages into a structured text format for
 *  frame rendering. Mirrors omp's `serializeConversation` contract. */
export function serializeMessages(
	messages: CompactableMessage[],
	options?: SerializeOptions,
): string {
	const toolResultMax = options?.toolResultMaxChars ?? TOOL_RESULT_MAX_CHARS;
	const headRatio = options?.truncateHeadRatio ?? TRUNCATE_HEAD_RATIO;
	const dimToolResults = options?.dimToolResults !== false;
	const includeThinking = options?.includeThinking !== false;

	const parts: string[] = [];
	let lastPrefix: string | null = null;

	const pushPart = (prefix: string, content: string) => {
		const lastIdx = parts.length - 1;
		if (lastIdx >= 0 && lastPrefix === prefix) {
			const last = parts[lastIdx];
			if (last)
				parts[lastIdx] =
					last.endsWith("\n") || content.startsWith("\n")
						? last + content
						: last + "\n" + content;
		} else {
			parts.push(prefix + content);
			lastPrefix = prefix;
		}
	};

	// First pass: identify useless call IDs (tool results marked useless
	// and not errors — nothing worth archiving).
	const uselessCallIds = new Set<string>();
	const resultTextByCallId = new Map<string, string>();
	for (const msg of messages) {
		if (msg.role !== "toolResult") continue;
		const text = extractTextContent(msg.content);
		if (text) {
			const id = msg.toolCallId;
			if (id) resultTextByCallId.set(id, text);
		}
	}

	const inlinedResultIds = new Set<string>();
	// Second pass: serialize each message.
	for (const msg of messages) {
		if (msg.role === "user") {
			const content =
				typeof msg.content === "string"
					? msg.content
					: extractTextContent(msg.content);
			if (content) pushPart("¶user:", stripDimMarkers(content));
		} else if (msg.role === "assistant") {
			const blocks = msg.content as
				| Array<{
						type: string;
						text?: string;
						thinking?: string;
						id?: string;
						name?: string;
						arguments?: unknown;
				  }>
				| undefined;
			for (const block of blocks ?? []) {
				if (block?.type === "text") {
					const text = stripDimMarkers(block.text ?? "");
					if (text.trim()) pushPart("¶ai:", text);
				} else if (block?.type === "thinking") {
					if (!includeThinking) continue;
					const thinking = stripDimMarkers(block.thinking ?? "");
					if (thinking.trim()) pushPart("¶think:", thinking);
				} else if (block?.type === "toolCall") {
					const id = block.id;
					if (id && uselessCallIds.has(id)) continue;
					const argsStr = formatToolArgs(block.arguments, headRatio);
					const callLines: string[] = [
						`${block.name ?? "unknown"}(${argsStr})`,
					];
					if (id) {
						const resultText = resultTextByCallId.get(id);
						if (resultText) {
							inlinedResultIds.add(id);
							callLines.push(
								renderResultBlock(
									resultText,
									toolResultMax,
									headRatio,
									dimToolResults,
								),
							);
						}
					}
					pushPart("¶call:", callLines.join("\n"));
				}
			}
		} else if (msg.role === "toolResult") {
			const id = msg.toolCallId;
			if (id && inlinedResultIds.has(id)) continue;
			const resultText = extractTextContent(msg.content);
			if (resultText)
				pushPart(
					"¶call:",
					`\n${renderResultBlock(resultText, toolResultMax, headRatio, dimToolResults)}`,
				);
		}
	}

	return parts.join("\n\n");
}

// ============================================================================
// Truncation helpers
// ============================================================================

/** Truncate text keeping head and tail, eliding the middle. */
export function truncateForSummary(
	text: string,
	maxChars: number,
	headRatio: number = TRUNCATE_HEAD_RATIO,
): string {
	if (text.length <= maxChars) return text;
	const headChars = Math.round(maxChars * headRatio);
	const tailChars = maxChars - headChars;
	const elided = text.length - maxChars;
	const tail = tailChars > 0 ? text.slice(-tailChars) : "";
	return `${text.slice(0, headChars)} …[${elided} chars elided…] ${tail}`;
}

// ============================================================================
// Internal helpers
// ============================================================================

export function extractTextContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(b): b is { type: string; text: string } =>
				typeof b === "object" &&
				b !== null &&
				"type" in b &&
				b.type === "text" &&
				"text" in b &&
				typeof (b as { text: string }).text === "string",
		)
		.map(b => (b as { text: string }).text)
		.join("");
}

export function formatToolArgs(args: unknown, headRatio: number): string {
	if (typeof args === "string")
		return truncateForSummary(
			elideDataUrls(args),
			TOOL_CALL_MAX_CHARS,
			headRatio,
		);
	if (typeof args === "object" && args !== null) {
		return truncateForSummary(
			Object.entries(args as Record<string, unknown>)
				.map(([key, value]) => `${key}=${JSON.stringify(value)}`)
				.join(", "),
			TOOL_CALL_MAX_CHARS,
			headRatio,
		);
	}
	return String(args ?? "");
}

export function renderResultBlock(
	rawText: string,
	maxChars: number,
	headRatio: number,
	dim: boolean,
): string {
	const body = truncateForSummary(
		elideDataUrls(stripDimMarkers(rawText)),
		maxChars,
		headRatio,
	);
	return dim
		? `<out>\n${DIM_ON}${body}${DIM_OFF}\n</out>`
		: `<out>\n${body}\n</out>`;
}
