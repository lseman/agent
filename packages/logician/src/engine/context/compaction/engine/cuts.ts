// Cuts.
import { randomUUID } from "node:crypto";

import type { CompactableMessage } from "../../../contracts/messages.ts";
import { estimateCompressableTokens } from "./tokens.ts";
import type { CutPointResult } from "./types.ts";

// ============================================================================
// Compaction trigger
// ============================================================================

// ============================================================================
// Cut point detection — turn-boundary-aware (never cuts mid-turn)
// ============================================================================

/** Valid cut-point positions in a message list (user message boundaries). */
export function findValidCutPoints(
	messages: CompactableMessage[],
	startIndex: number,
	endIndex: number,
): number[] {
	const cutPoints: number[] = [];
	for (let i = startIndex; i < endIndex; i++) {
		const message = messages[i];
		if (!message) continue;
		const role = message.role;
		// An assistant message is a valid split-turn cut: the kept tail starts
		// with the assistant call and its results follow it, so a call is never
		// separated from its results. Without it, a long agentic turn (one user
		// message, many tool rounds) has no cut point and can't be compacted.
		if (
			role === "user" ||
			role === "assistant" ||
			role === "custom" ||
			role === "branchSummary" ||
			role === "compactionSummary"
		) {
			cutPoints.push(i);
		}
		// Never cut at tool results — they belong to the preceding call.
	}
	return cutPoints;
}

/** Find the user-visible message that starts the turn containing a given index. */
export function findTurnStartIndex(
	messages: CompactableMessage[],
	entryIndex: number,
	startIndex: number,
): number {
	for (let i = entryIndex; i >= startIndex; i--) {
		const message = messages[i];
		if (!message) continue;
		const role = message.role;
		if (
			role === "custom" ||
			role === "branchSummary" ||
			role === "compactionSummary"
		) {
			return i;
		}
		if (role === "user") {
			return i;
		}
	}
	return -1;
}

/** Find the compaction cut point keeping approximately keepRecentTokens from the end. */
export function findCutPoint(
	messages: CompactableMessage[],
	startIndex: number,
	endIndex: number,
	keepRecentTokens: number,
): CutPointResult {
	// Assign entry IDs to messages that don't have them
	for (const msg of messages) {
		if (!msg) continue;
		const m = msg as CompactableMessage & { entryId?: string };
		if (!m.entryId) {
			m.entryId = randomUUID();
		}
	}
	const cutPoints = findValidCutPoints(messages, startIndex, endIndex);

	if (cutPoints.length === 0) {
		return {
			firstKeptIndex: startIndex,
			turnStartIndex: -1,
			isSplitTurn: false,
			protectedStartIndex: startIndex,
			protectedEndIndex: endIndex,
		};
	}

	let accumulatedTokens = 0;
	let cutIndex = endIndex; // No message old enough to cut unless found below.
	let crossedBudget = false;

	// Walk backwards accumulating tokens
	for (let i = endIndex - 1; i >= startIndex; i--) {
		const message = messages[i];
		if (!message) continue;
		accumulatedTokens += estimateCompressableTokens(message);

		if (accumulatedTokens >= keepRecentTokens) {
			crossedBudget = true;
			// Find the nearest valid cut point >= this position
			cutIndex = cutPoints[0] ?? endIndex;
			for (const cp of cutPoints) {
				if (cp >= i) {
					cutIndex = cp;
					break;
				}
			}
			break;
		}
	}

	// Entire range fits within the recent-token budget — nothing to compact.
	if (!crossedBudget) {
		return {
			firstKeptIndex: startIndex,
			turnStartIndex: -1,
			isSplitTurn: false,
			protectedStartIndex: startIndex,
			protectedEndIndex: endIndex,
		};
	}

	// Walk backward past non-message entries (metadata, labels, etc.)
	while (cutIndex > startIndex) {
		const role = messages[cutIndex - 1]?.role;
		if (role === "compactionSummary" || role === "branchSummary") {
			break;
		}
		if (
			role === "user" ||
			role === "assistant" ||
			role === "toolResult" ||
			role === "tool"
		) {
			break;
		}
		cutIndex--;
	}

	const isUserMessage = messages[cutIndex]?.role === "user";
	const turnStartIndex = isUserMessage
		? -1
		: findTurnStartIndex(messages, cutIndex, startIndex);

	return {
		firstKeptIndex: cutIndex,
		firstKeptEntryId: messages[cutIndex]?.entryId,
		turnStartIndex,
		isSplitTurn: !isUserMessage && turnStartIndex !== -1,
		protectedStartIndex: startIndex,
		protectedEndIndex: endIndex,
	};
}
