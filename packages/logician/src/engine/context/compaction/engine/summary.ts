import type { CompactableMessage } from "../../../contracts/messages.ts";
import { serializeConversation } from "../history/serialization.ts";

import type { CompactionSettings } from "./types.ts";

export function extractTouchedFiles(messages: CompactableMessage[]): string[] {
	const files = new Set<string>();
	for (const msg of messages) {
		if (!msg) continue;
		if (typeof msg.content === "string") {
			const matches = msg.content.match(
				/(?:(?:\/[a-zA-Z0-9_.-]+)+|[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]+|\b\w+\.(?:ts|js|json|md|py|rs|go|html|css|tsx|jsx)\b)/g,
			);
			if (matches) {
				for (const match of matches.slice(0, 10)) {
					if (match.length > 2 && !match.startsWith("//")) files.add(match);
				}
			}
		}
	}
	return Array.from(files).slice(0, 12);
}

export function extractInitialGoal(messages: CompactableMessage[]): string {
	for (const msg of messages) {
		if (msg && msg.role === "user" && typeof msg.content === "string") {
			const text = msg.content.trim();
			if (text.length > 0) {
				return text.length > 300 ? `${text.slice(0, 297)}...` : text;
			}
		}
	}
	return "Complete user request";
}

export function generateInlineSummary(
	messages: CompactableMessage[],
	settings: CompactionSettings,
): string {
	const conversationText = serializeConversation(
		messages as Array<{
			role: string;
			content: string | Array<{ type: string; text?: string }>;
		}>,
	);

	const tokenBudget =
		(settings.contextWindow ?? 128000) - settings.reserveTokens;
	const maxSummaryChars = Math.min(
		2000,
		Math.max(200, Math.floor(tokenBudget * 0.3)),
	);

	const initialGoal = extractInitialGoal(messages);
	const touchedFiles = extractTouchedFiles(messages);
	const filesList =
		touchedFiles.length > 0
			? touchedFiles.map(f => `- \`${f}\``).join("\n")
			: "- (no specific files identified)";

	let summary = `<context-compaction reason="auto">
# Context Compaction Summary

## Goal
${initialGoal}

## Key Files Touched
${filesList}

## Progress & Completed Operations
- Earlier conversation compacted to fit token budget.
- Context and decisions summarized below.

## Next Steps
[Continue from the retained recent context]
</context-compaction>`;

	// Append truncated conversation for context
	if (conversationText.length > maxSummaryChars) {
		summary += `\n\n[Conversation context (truncated to ${maxSummaryChars} chars):]\n${conversationText.slice(0, maxSummaryChars)}`;
	} else {
		summary += `\n\n${conversationText}`;
	}

	return summary;
}
