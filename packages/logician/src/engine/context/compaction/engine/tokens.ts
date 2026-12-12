import type {
	AgentMessage,
	CompactableMessage,
} from "../../../contracts/messages.ts";
import {
	type Archive,
	computeFrameTokenOverhead,
	SNAPCOMPACT_PRESERVE_KEY,
} from "../bitmap/index.ts";

import type { ContextUsageEstimate } from "./types.ts";

// ============================================================================
// Token estimation — dual-mode: provider usage when available, char heuristic fallback
// ============================================================================

export const ESTIMATED_IMAGE_CHARS = 4800;

/** Estimate tokens for one message using character heuristic. Conservative (overestimates). */
export function estimateCompressableTokens(
	message: AgentMessage | CompactableMessage,
): number {
	if (!message) return 0;
	const msg = message as AgentMessage & { content?: unknown };
	let chars = 0;
	let frameTokens = 0;

	const content = typeof msg.content === "string" ? msg.content : "";
	const textContent = content || "";

	const role = msg.role as string;
	if (role === "user") {
		chars += textContent.length;
	} else if (role === "assistant") {
		const agentMsg = msg as unknown as AgentMessage & { content?: unknown[] };
		if (Array.isArray(agentMsg.content)) {
			for (const block of agentMsg.content ?? []) {
				if (typeof block === "object" && block !== null) {
					const bo = block as Record<string, unknown>;
					if (bo.type === "text" && typeof bo.text === "string") {
						chars += bo.text.length;
					} else if (
						bo.type === "thinking" &&
						typeof bo.thinking === "string"
					) {
						chars += bo.thinking.length;
					} else if (bo.type === "toolCall" && typeof bo.name === "string") {
						const argsStr =
							typeof bo.arguments === "string"
								? bo.arguments
								: JSON.stringify(bo.arguments ?? {});
						chars += bo.name.length + argsStr.length;
					} else if ((block as { type?: string }).type === "image") {
						chars += ESTIMATED_IMAGE_CHARS;
					}
				}
			}
		} else {
			chars += textContent.length;
		}
	} else if (role === "toolResult" || role === "tool") {
		chars += textContent.length;
	} else if (role === "custom") {
		chars += textContent.length;
	} else if (role === "branchSummary" || role === "compactionSummary") {
		// CompactableMessage stores this text under `.content` (already read
		// above as `textContent`) — `.summary` is a stale field name that is
		// never set on the actual constructed message and always undefined.
		chars += textContent.length;
		// Add token overhead for PNG frames stored in snapcompact archive.
		const branchMsg = msg as { snapcompact?: Record<string, unknown> };
		const archive = branchMsg.snapcompact?.[SNAPCOMPACT_PRESERVE_KEY] as
			| Archive
			| undefined;
		const frames = archive?.frames ?? [];
		const hasFrames =
			frames.length > 0 && frames.every(frame => Boolean(frame.data));
		chars += hasFrames
			? (archive?.textHead?.length ?? 0) + (archive?.textTail?.length ?? 0)
			: (archive?.text?.length ?? 0);
		frameTokens = hasFrames ? computeFrameTokenOverhead(frames) : 0;
	} else {
		chars += textContent.length;
	}

	// Use content-aware heuristic instead of naive char/4
	const contentType = estimateCompressableTokens.classifyContentType(content);
	const ratio = estimateCompressableTokens.getRatio(contentType);
	return Math.ceil(chars / ratio) + frameTokens;
}

/** Classify content type for token estimation. */
estimateCompressableTokens.classifyContentType = (text: string): string => {
	if (!text || text.length < 16) return "natural";
	const trimmed = text.trim();

	// JSON detection: starts with { or [, balanced braces
	const startsJSON =
		(trimmed.startsWith("{") || trimmed.startsWith("[")) &&
		trimmed.includes(":") &&
		(trimmed.match(/"[^"]*"\s*:/g) || []).length >= 2;
	if (startsJSON) {
		const braceRatio =
			(trimmed.match(/[{}[\]]/g) || []).length /
			trimmed.replace(/[\s\n\r]/g, "").length;
		if (braceRatio > 0.1) return "json";
	}

	// Code detection: known keywords, operators, patterns
	const codeKeywords = [
		"function|const|let|var|class|import|export|return|if|else|for|while",
		"def |async |await |yield |lambda |struct|enum|interface",
		"public|private|protected|static|void|extends|implements",
		"try|catch|finally|throw|new|this|super|instanceof",
	];
	const codePattern = new RegExp(codeKeywords.join("|"), "i");
	const codeRatio =
		(
			trimmed.match(
				/\b(function|const|let|var|class|import|export|return|if|else|for|while|def |async |await)\b/gi,
			) || []
		).length / Math.max(1, trimmed.split(/\s+/).length);
	if (codePattern.test(trimmed) || codeRatio > 0.05) return "code";

	// Multi-byte detection for natural language
	const multiByte = (trimmed.match(/[\u0080-\uFFFF]/g) || []).length;
	const multiByteRatio = multiByte / trimmed.length;

	if (multiByteRatio > 0.3) return "unicode";
	if (multiByteRatio > 0.05) return "natural-unicode";
	return "natural";
};

/** Get token-to-char ratio for content type. */
estimateCompressableTokens.getRatio = (type: string): number => {
	switch (type) {
		case "json":
			return 1.5;
		case "code":
			return 2;
		case "unicode":
			return 1.5;
		case "natural-unicode":
			return 2.5;
		default:
			return 3.5;
	}
};

/**
 * The engine's own token estimate (provider usage + content heuristics), in
 * the units compactToFit compares `triggerTokens` against. It can differ from
 * the exact BPE count by ±60% depending on content, so callers that decide
 * on BPE counts should scale their trigger into these units.
 */
export function estimateCompactionTokens(
	messages: CompactableMessage[],
): number {
	return estimateContextTokens(messages).tokens;
}

/** Estimate context tokens using provider usage (when available) + estimation. */
export function estimateContextTokens(
	messages: CompactableMessage[],
): ContextUsageEstimate {
	// Try to find provider-reported usage from the last assistant message
	let usageTokens = 0;
	let lastUsageIndex: number | null = null;

	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i] as AgentMessage & {
			usage?: Record<string, number> | undefined;
		};
		if (msg.role === "assistant" && msg.usage) {
			usageTokens =
				msg.usage.totalTokens ??
				(msg.usage.input || 0) +
					(msg.usage.output || 0) +
					(msg.usage.cacheRead || 0) +
					(msg.usage.cacheWrite || 0);
			lastUsageIndex = i;
			break;
		}
	}

	if (lastUsageIndex !== null && usageTokens > 0) {
		// Usage-based: provider gave us exact token count up to this message
		let trailingTokens = 0;
		for (let i = lastUsageIndex + 1; i < messages.length; i++) {
			const message = messages[i];
			if (message) trailingTokens += estimateCompressableTokens(message);
		}
		return {
			tokens: usageTokens + trailingTokens,
			usageTokens,
			trailingTokens,
			lastUsageIndex,
		};
	}

	// Fallback: full char-based estimation
	let estimated = 0;
	for (const msg of messages) {
		estimated += estimateCompressableTokens(
			msg as AgentMessage | CompactableMessage,
		);
	}
	return {
		tokens: estimated,
		usageTokens: 0,
		trailingTokens: estimated,
		lastUsageIndex: null,
	};
}
