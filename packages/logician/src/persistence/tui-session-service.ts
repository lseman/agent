// ── TUI session service ──────────────────────────────────────────────────
// Backs the session browser, resume, rename, and delete over agent-core's
// JSONL Session/SessionRegistry tree — replaces the old SQLite SessionStore.
// One Session per conversation, cwd-scoped listing, Turn[] persisted as
// opaque entries via turn-entries.ts.

import { SessionRegistry, type SessionStore } from "../engine/index.ts";
import type { Turn } from "../transcript/transcript.ts";
import {
	buildTurnTree,
	loadTurns as loadTurnsFromSession,
	saveTurn as saveTurnToSession,
	type TuiSessionTreeNode,
} from "../transcript/turn-entries.ts";

export interface TuiSessionSummary {
	id: string;
	name: string;
	preview: string;
	lastUpdated: string;
	messageCount: number;
}

export type { TuiSessionTreeNode } from "../transcript/turn-entries.ts";
export { inferSessionTitle, isGeneratedSessionTitle } from "./session-title.ts";

export class TuiSessionService {
	private manager: SessionRegistry;
	private cwd: string;
	private currentSessionId: string | null = null;
	// One Session instance per id, reused across calls. Session's own
	// activeLeafId is cached in-memory on construction — a second instance
	// for the same id would go stale the moment either one appends an entry
	// (branching, compaction, turn saves), so every accessor below must
	// route through this cache rather than ask SessionRegistry fresh each time.
	private openSessions = new Map<string, SessionStore>();

	constructor(cwd: string) {
		this.cwd = cwd;
		this.manager = new SessionRegistry();
	}

	getCwd(): string {
		return this.cwd;
	}

	private open(id: string): SessionStore | null {
		const cached = this.openSessions.get(id);
		if (cached) return cached;
		const session = this.manager.getSession(id);
		if (session) this.openSessions.set(id, session);
		return session;
	}

	/** Create a new session for this project. Returns its id. */
	createSession(name = "New Session"): string {
		const session = this.manager.createSession(this.cwd, name);
		const id = session.getMeta().id;
		this.openSessions.set(id, session);
		this.currentSessionId = id;
		return id;
	}

	getSession(id: string): TuiSessionSummary | null {
		const session = this.open(id);
		if (!session) return null;
		const meta = session.getMeta();
		const turns = loadTurnsFromSession(session);
		return {
			id: meta.id,
			name: meta.name ?? "Untitled Session",
			preview: firstUserPreview(turns),
			lastUpdated: new Date(meta.lastActivity).toISOString(),
			messageCount: turns.length,
		};
	}

	/**
	 * Get the underlying Session instance for a conversation, so a caller
	 * (e.g. AgentHarness.attachSession) can use it as the durable
	 * branch/compaction/model journal for the same conversation this service
	 * already persists Turns to. Always the same cached instance this service
	 * itself reads/writes through — never a second Session for the same id.
	 */
	getRawSession(id: string): SessionStore | null {
		return this.open(id);
	}

	/** List sessions for this project, most recently active first. */
	listSessions(): TuiSessionSummary[] {
		return this.manager.listSessionInfos(this.cwd).map(info => ({
			id: info.id,
			name: info.name ?? "Untitled Session",
			preview: info.preview || "(no messages)",
			lastUpdated: new Date(info.lastActivity).toISOString(),
			messageCount: info.messageCount,
		}));
	}

	renameSession(id: string, name: string): boolean {
		const session = this.open(id);
		if (!session) return false;
		session.setName(name);
		return true;
	}

	deleteSession(id: string): boolean {
		this.openSessions.delete(id);
		return this.manager.deleteSession(id);
	}

	getCurrentSessionId(): string | null {
		return this.currentSessionId;
	}

	setCurrentSession(id: string): void {
		this.currentSessionId = id;
	}

	/** Persist a completed turn to a session. */
	saveTurn(sessionId: string, turn: Turn): void {
		const session = this.open(sessionId);
		if (!session) return;
		saveTurnToSession(session, turn);
	}

	/** Load all turns for a session, in conversation order. */
	loadTurns(sessionId: string): Turn[] {
		const session = this.open(sessionId);
		if (!session) return [];
		return loadTurnsFromSession(session);
	}

	/** Return persisted TUI turns as a flat list (depth-first branch order). */
	getTurnTree(sessionId: string): TuiSessionTreeNode[] {
		const session = this.open(sessionId);
		if (!session) return [];
		return buildTurnTree(session.loadEntries(), session.getLeafEntryId());
	}

	/** Select a persisted turn as the active leaf and return its transcript path. */
	checkoutTurn(sessionId: string, entryId: string): Turn[] {
		const session = this.open(sessionId);
		if (!session) return [];
		session.checkout(entryId);
		return loadTurnsFromSession(session);
	}

	/** Delete all but the `keep` most recently active sessions. Returns count deleted. */
	keepRecent(keep = 100): number {
		const deleted = this.manager.keepRecent(this.cwd, keep);
		this.openSessions.clear();
		return deleted;
	}
}

function firstUserPreview(turns: Turn[]): string {
	for (const turn of turns) {
		if (turn.userMessage?.content) return turn.userMessage.content;
	}
	return "";
}
