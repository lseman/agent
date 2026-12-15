// ── Turn ↔ session entry projection ──────────────────────────────────────
// The TUI's live/rendered unit is a Turn (interleaved AssistantChunk[] with
// full tool/thinking detail — see transcript.ts). The persisted unit is a
// CustomSessionEntry<Turn> in agent-core's JSONL tree: the whole Turn is
// stored verbatim as opaque app data, so nothing about it (thinking chunks,
// tool args/results/durations, subagent chunks) is lost on save or resume —
// unlike the old SQLite path, which discarded thinking/tool chunks entirely.

import type {
	CustomSessionEntry,
	SessionEntry,
	SessionStore,
} from "../engine/index.ts";
import type { Turn } from "./transcript.ts";

const TURN_CUSTOM_TYPE = "tui_turn";

type TurnSessionEntry = CustomSessionEntry<Turn> & { customType: "tui_turn" };

function isTurnEntry(entry: SessionEntry): entry is TurnSessionEntry {
	return entry.type === "custom" && entry.customType === TURN_CUSTOM_TYPE;
}

/** Persist a completed turn as one entry. Only call once `turn.isComplete`. */
export function saveTurn(session: SessionStore, turn: Turn): void {
	session.appendCustom(TURN_CUSTOM_TYPE, turn);
}

/** Reconstruct the turn list for a session from its entry tree (root→leaf path). */
export function loadTurns(session: SessionStore): Turn[] {
	return session
		.getPathToRootEntries()
		.filter(isTurnEntry)
		.map(entry => entry.data);
}

export interface TuiSessionTreeNode {
	id: string;
	parentId?: string;
	label: string;
	preview: string;
	timestamp: number;
	isCurrent: boolean;
	hasChildren: boolean;
}

/** Project persisted turns into depth-first branch order without reading storage. */
export function buildTurnTree(
	entries: readonly SessionEntry[],
	leafEntryId: string | undefined,
): TuiSessionTreeNode[] {
	const byId = new Map(entries.map(entry => [entry.id, entry]));
	const turnsTyped = entries.filter(isTurnEntry);
	const turnIds = new Set(turnsTyped.map(entry => entry.id));
	const nearestTurn = (start?: string): string | undefined => {
		let id = start;
		while (id) {
			if (turnIds.has(id)) return id;
			id = byId.get(id)?.parentId;
		}
		return undefined;
	};
	const children = new Map<string | undefined, typeof turnsTyped>();
	for (const entry of turnsTyped) {
		const parentId = nearestTurn(entry.parentId);
		const siblings = children.get(parentId) ?? [];
		siblings.push(entry);
		children.set(parentId, siblings);
	}
	const currentTurnId = nearestTurn(leafEntryId);
	const result: TuiSessionTreeNode[] = [];
	const visit = (entry: (typeof turnsTyped)[number]): void => {
		const turn = entry.data;
		const content = turn.userMessage?.content?.trim() || "(empty turn)";
		const childEntries = children.get(entry.id) ?? [];
		result.push({
			id: entry.id,
			parentId: nearestTurn(entry.parentId),
			label: content.split(/\r?\n/, 1)[0]?.slice(0, 72) || "(empty turn)",
			preview: content,
			timestamp: entry.timestamp,
			isCurrent: entry.id === currentTurnId,
			hasChildren: childEntries.length > 0,
		});
		for (const child of childEntries) visit(child);
	};
	for (const root of children.get(undefined) ?? []) visit(root);
	return result;
}
