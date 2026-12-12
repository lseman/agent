import { DEFAULT_TRUNCATION } from "../../../contracts/config.ts";
import type { CompactableMessage } from "../../../contracts/messages.ts";
import { estimateContextTokens } from "./tokens.ts";
import type {
	CompactToFitResult,
	PrunedToolOutputsResult,
	PruneHistoricalToolOutputsOptions,
} from "./types.ts";

// How many trailing messages micro-compaction leaves untouched — the model is
// usually still acting on them.
export const MICRO_COMPACT_KEEP_RECENT = 6;

export function microCompactMaxChars(role: string): number {
	// Tool results tolerate the most trimming; user prompts the least — losing
	// part of the task statement is worse than a long context.
	const limits = DEFAULT_TRUNCATION.microCompactMaxChars;
	if (role === "tool" || role === "toolResult") return limits.tool;
	if (role === "assistant") return limits.assistant;
	return limits.default;
}

export function truncateMiddle(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const half = Math.max(1, Math.floor((maxChars - 32) / 2));
	return `${text.slice(0, half)}\n...[compacted ${text.length - half * 2} chars]...\n${text.slice(-half)}`;
}

/**
 * Prunes historical tool results in older turns while keeping recent turns intact.
 * SOTA coding agents do not retain 500-line historical compiler logs from 10 turns ago.
 */
export function pruneHistoricalToolOutputs(
	messages: CompactableMessage[],
	options: PruneHistoricalToolOutputsOptions = {},
): PrunedToolOutputsResult {
	const keepRecentTurns = options.keepRecentTurns ?? 2;
	const maxChars = options.maxHistoricalChars ?? 600;
	const headLines = options.headLines ?? 5;
	const tailLines = options.tailLines ?? 5;

	// Find the start index of the protected recent window
	let userTurnsSeen = 0;
	let protectedStartIndex = 0;

	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg && msg.role === "user") {
			userTurnsSeen++;
			if (userTurnsSeen === keepRecentTurns) {
				protectedStartIndex = i;
				break;
			}
		}
	}

	let prunedCount = 0;
	let charactersSaved = 0;
	const tokensBefore = estimateContextTokens(messages).tokens;

	const prunedMessages = messages.map((m, index) => {
		if (index >= protectedStartIndex) return m;
		const role = m.role as string;
		if (role !== "tool" && role !== "toolResult" && role !== "bashExecution") {
			return m;
		}

		const content = typeof m.content === "string" ? m.content : "";
		if (content.length <= maxChars) return m;

		const lines = content.split("\n");
		let trimmedContent: string;

		if (lines.length > headLines + tailLines + 2) {
			const head = lines.slice(0, headLines).join("\n");
			const tail = lines.slice(-tailLines).join("\n");
			const omittedLines = lines.length - headLines - tailLines;
			trimmedContent = `${head}\n\n[... historical output trimmed (${omittedLines} lines omitted) ...]\n\n${tail}`;
		} else {
			trimmedContent = truncateMiddle(content, maxChars);
		}

		prunedCount++;
		charactersSaved += content.length - trimmedContent.length;
		return { ...m, content: trimmedContent };
	});

	const tokensAfter = estimateContextTokens(prunedMessages).tokens;

	return {
		messages: prunedMessages,
		prunedCount,
		charactersSaved,
		tokensSaved: Math.max(0, tokensBefore - tokensAfter),
		changed: prunedCount > 0,
	};
}

export function microCompactCompactableMessages(
	messages: CompactableMessage[],
): CompactToFitResult {
	const tokensBefore = estimateContextTokens(messages).tokens;

	// Step 1: Prune historical tool outputs older than 2 turns
	const pruned = pruneHistoricalToolOutputs(messages, {
		keepRecentTurns: 2,
		maxHistoricalChars: 600,
	});

	// Step 2: Role-aware micro-compaction on oversized messages
	const trimmed = pruned.messages.map((m, index) => {
		if (index >= pruned.messages.length - MICRO_COMPACT_KEEP_RECENT) return m;
		if (typeof m.content !== "string") return m;
		const maxChars = microCompactMaxChars(m.role);
		if (m.content.length <= maxChars) return m;
		return { ...m, content: truncateMiddle(m.content, maxChars) };
	});

	const tokensAfter = estimateContextTokens(trimmed).tokens;
	return {
		messages: trimmed,
		tokensBefore,
		tokensAfter,
		changed: tokensAfter < tokensBefore,
	};
}
