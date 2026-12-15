// ── Durable Session Store ───────────────────────────────────────────────
// JSONL-based session persistence for the agent harness.
//
// A session is a named JSONL file where each line is a persisted message
// (role, content, timestamp). The harness writes a line after each message
// event (message_end), so the file is always up-to-date.
//
// Key operations:
// - append(msg): persist one message to the current session file
// - load(): return all messages from the session file
// - listSessions(): return all known session IDs
// - checkout(entryId): select the active leaf in the conversation tree
// - clear(): remove the session directory
//
// Design: minimal, file-based. No database. Each session is an append-only
// JSONL conversation tree plus metadata naming its active leaf. Sessions live at
// <cwd>/.logician/sessions/<sessionId>/

import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import {
	appendFileSync,
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	truncateSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { markPathIgnoredByCloudSync } from "./cloud-sync.ts";

// ── Types ───────────────────────────────────────────────────────────────

/** A persisted session message. Mirrors the Message type for persistence. */
export interface SessionMessage {
	role: string;
	content: string | null;
	tool_call_id?: string | undefined;
	tool_calls?:
		| Array<{
				id: string;
				name: string;
				arguments: string;
		  }>
		| undefined;
	name?: string | undefined;
	timestamp: number;
	/** UUID for this message entry (tree-based tracking). */
	entryId?: string | undefined;
	/** UUID of the parent entry (enables tree traversal). */
	parentId?: string | undefined;
}

interface MessageSessionEntry {
	type: "message";
	id: string;
	parentId?: string | undefined;
	timestamp: number;
	message: SessionMessage;
}

interface ModelChangeSessionEntry {
	type: "model_change";
	id: string;
	parentId?: string | undefined;
	timestamp: number;
	model: string;
}

interface ThinkingLevelSessionEntry {
	type: "thinking_level_changed";
	id: string;
	parentId?: string | undefined;
	timestamp: number;
	thinkingLevel: string;
}

interface ActiveToolsSessionEntry {
	type: "active_tools_change";
	id: string;
	parentId?: string | undefined;
	timestamp: number;
	activeToolNames: string[];
}

interface SettingsChangeSessionEntry {
	type: "settings_change";
	id: string;
	parentId?: string | undefined;
	timestamp: number;
	key: string;
	value: string | null;
	previousValue?: string | null | undefined;
}

interface CompactionSessionEntry {
	type: "compaction";
	id: string;
	parentId?: string | undefined;
	timestamp: number;
	summary: string;
	firstKeptEntryId?: string | undefined;
	tokensBefore: number;
	/** Snapcompact preserve data (frame archive), restored on resume. */
	snapcompact?: Record<string, unknown> | undefined;
}

interface BranchSummarySessionEntry {
	type: "branch_summary";
	id: string;
	parentId?: string | undefined;
	timestamp: number;
	fromId?: string | undefined;
	summary: string;
}

interface LabelSessionEntry {
	type: "label";
	id: string;
	parentId?: string | undefined;
	timestamp: number;
	targetId: string;
	label?: string | undefined;
}

/**
 * Opaque app-defined data, keyed by `customType`. Lets a consumer (e.g. the
 * TUI) persist its own render-time shape in the same tree without agent-core
 * needing to know what it is. Never participates in `buildContext()`.
 */
export interface CustomSessionEntry<T = unknown> {
	type: "custom";
	id: string;
	parentId?: string | undefined;
	timestamp: number;
	customType: string;
	data: T;
}

export type SessionEntry =
	| MessageSessionEntry
	| ModelChangeSessionEntry
	| ThinkingLevelSessionEntry
	| ActiveToolsSessionEntry
	| SettingsChangeSessionEntry
	| CompactionSessionEntry
	| BranchSummarySessionEntry
	| LabelSessionEntry
	| CustomSessionEntry;

export interface SessionContext {
	messages: SessionMessage[];
	model?: string;
	thinkingLevel?: string;
	activeToolNames?: string[];
	settings: Map<string, string | null>;
	labels: Map<string, string>;
}

/** Session metadata (name, creation time, message count). */
export interface SessionMeta {
	id: string;
	createdAt: number;
	messageCount: number;
	lastActivity: number;
	name?: string | undefined;
	/** Working directory the session was started in — scopes browser listing to a project. */
	cwd?: string | undefined;
	/** UUID of the parent session (for forked sessions). */
	parentId?: string | undefined;
	/** Selected entry leaf for durable branch checkout. */
	activeLeafId?: string | undefined;
	/** Cached first user message on the selected branch, bounded for browsing. */
	preview?: string | undefined;
	/** Session format version (for migration). */
	version?: number;
}

/**
 * Configuration for session persistence.
 */
export interface SessionConfig {
	/** Base directory for session files (default: <cwd>/.logician/sessions). */
	baseDir?: string;
	/** Whether to enable session persistence (default: false). */
	enabled?: boolean;
	/** Working directory the session was started in — scopes browser listing to a project. */
	cwd?: string;
	/** UUID of the parent session (for forked sessions). */
	parentId?: string | undefined;
	/** Session format version (auto-upgraded on load). */
	version?: number;
	/**
	 * Window (ms) in which journal fsyncs and metadata rewrites are coalesced
	 * into one disk sync per burst (default 100).
	 */
	flushDelayMs?: number;
	/** Force an immediate flush once unsynced journal bytes exceed this (default 512 KiB). */
	maxPendingBytes?: number;
	/** Receives durability transitions; observer failures never interrupt persistence. */
	onDurabilityChange?: (diagnostic: SessionDurabilityDiagnostic) => void;
}

export interface SessionDurabilityDiagnostic {
	sessionId: string;
	status: "degraded" | "recovered";
	error?: Error;
}

export interface SessionListOptions {
	offset?: number;
	limit?: number;
}

/** Session listing entry for the browser UI — metadata plus a text preview. */
export interface SessionInfo extends SessionMeta {
	/** First user message text, for browser preview. */
	preview: string;
}

export class SessionCorruptionError extends Error {
	constructor(
		message: string,
		readonly filePath: string,
		readonly lineNumber?: number,
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = "SessionCorruptionError";
	}
}

const DEFAULT_BASE_DIR = ".logician/sessions";
const SESSIONS_DIR = "sessions";
const META_FILE = "meta.json";
const DEFAULT_FLUSH_DELAY_MS = 100;
const DEFAULT_MAX_PENDING_BYTES = 512 * 1024;
const durabilityChannel = channel("logician.session.durability");

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasEntryBase(value: Record<string, unknown>): boolean {
	return (
		typeof value.type === "string" &&
		typeof value.id === "string" &&
		value.id.length > 0 &&
		Number.isFinite(value.timestamp) &&
		(value.parentId === undefined || typeof value.parentId === "string")
	);
}

function isValidSessionEntry(value: unknown): value is SessionEntry {
	if (!isRecord(value) || !hasEntryBase(value)) return false;
	switch (value.type) {
		case "message":
			return (
				isRecord(value.message) &&
				typeof value.message.role === "string" &&
				(value.message.content === null ||
					typeof value.message.content === "string")
			);
		case "model_change":
			return typeof value.model === "string";
		case "thinking_level_changed":
			return typeof value.thinkingLevel === "string";
		case "active_tools_change":
			return (
				Array.isArray(value.activeToolNames) &&
				value.activeToolNames.every(name => typeof name === "string")
			);
		case "settings_change":
			return (
				typeof value.key === "string" &&
				(value.value === null || typeof value.value === "string") &&
				(value.previousValue === undefined ||
					value.previousValue === null ||
					typeof value.previousValue === "string")
			);
		case "compaction":
			return (
				typeof value.summary === "string" &&
				Number.isFinite(value.tokensBefore) &&
				(value.firstKeptEntryId === undefined ||
					typeof value.firstKeptEntryId === "string")
			);
		case "branch_summary":
			return (
				typeof value.summary === "string" &&
				(value.fromId === undefined || typeof value.fromId === "string")
			);
		case "label":
			return (
				typeof value.targetId === "string" &&
				(value.label === undefined || typeof value.label === "string")
			);
		case "custom":
			return typeof value.customType === "string";
		default:
			return false;
	}
}

function isValidSessionMeta(value: unknown): value is SessionMeta {
	if (!isRecord(value)) return false;
	return (
		typeof value.id === "string" &&
		Number.isFinite(value.createdAt) &&
		Number.isSafeInteger(value.messageCount) &&
		(value.messageCount as number) >= 0 &&
		Number.isFinite(value.lastActivity) &&
		(value.name === undefined || typeof value.name === "string") &&
		(value.preview === undefined || typeof value.preview === "string") &&
		(value.cwd === undefined || typeof value.cwd === "string") &&
		(value.parentId === undefined || typeof value.parentId === "string") &&
		(value.activeLeafId === undefined ||
			typeof value.activeLeafId === "string") &&
		(value.version === undefined || Number.isSafeInteger(value.version))
	);
}

// ── SessionStore class ──────────────────────────────────────────────────
// Append-only JSONL conversation tree for one harness session. Execution state
// belongs exclusively to the Run Kernel. Also the sole persistence layer for
// TUI conversation history and its session browser — see SessionRegistry below.

export class SessionStore {
	private readonly dir: string;
	private readonly filePath: string;
	private readonly metaPath: string;
	private messageCount = 0;
	private readonly createdAt: number;
	private lastActivity: number;
	private name?: string | undefined;
	private cwd?: string | undefined;
	private parentId?: string | undefined;
	private activeLeafId?: string | undefined;
	private preview: string | undefined;
	private durabilityError: Error | undefined;
	private readonly onDurabilityChange: SessionConfig["onDurabilityChange"];
	private version = 3;
	private readonly flushDelayMs: number;
	private readonly maxPendingBytes: number;
	private pendingJournalBytes = 0;
	private metaDirty = false;
	private flushTimer: NodeJS.Timeout | null = null;
	/** Cached append handle — one open per flush burst, not one per entry.
	 * Released at every flush so a file replaced between bursts is picked up. */
	private journalFd: number | null = null;

	constructor(
		private readonly sessionId: string,
		config?: SessionConfig,
	) {
		this.dir = join(
			config?.baseDir ?? DEFAULT_BASE_DIR,
			SESSIONS_DIR,
			sessionId,
		);
		this.filePath = join(this.dir, "messages.jsonl");
		this.metaPath = join(this.dir, META_FILE);
		this.onDurabilityChange = config?.onDurabilityChange;
		this.parentId = config?.parentId;
		this.cwd = config?.cwd;
		this.createdAt = Date.now();
		this.lastActivity = this.createdAt;
		this.flushDelayMs = config?.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS;
		this.maxPendingBytes = config?.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES;

		// Load existing version for migration
		const existingMeta = this.getMetaSilent();
		if (existingMeta) {
			this.createdAt = existingMeta.createdAt ?? this.createdAt;
			this.messageCount = existingMeta.messageCount ?? this.messageCount;
			this.lastActivity = existingMeta.lastActivity ?? this.lastActivity;
			this.preview = existingMeta.preview;
			this.name = existingMeta.name;
			this.cwd = config?.cwd ?? existingMeta.cwd;
			this.parentId = config?.parentId ?? existingMeta.parentId;
			this.activeLeafId = existingMeta.activeLeafId;
			this.version = (config?.version ?? existingMeta.version ?? 1) as number;
			this.migrateVersion();
		} else {
			this.version = config?.version ?? 3;
		}

		// Initialize session directory, then reconcile the metadata projection
		// from the authoritative append-only journal. This repairs a crash after
		// the journal append but before the metadata rename.
		this.init();
		this.reconcileMetaFromJournal();
	}

	/** Create the session directory and meta file if they don't exist. */
	private init(): void {
		mkdirSync(this.dir, { recursive: true });
		markPathIgnoredByCloudSync(this.dir);

		if (!this.getMetaSilent()) {
			this.writeMetaAtomically({
				id: this.sessionId,
				createdAt: this.createdAt,
				messageCount: 0,
				lastActivity: this.lastActivity,
				cwd: this.cwd,
				name: this.name,
				parentId: this.parentId,
				version: this.version,
			});
		}
	}

	// ── Core operations ─────────────────────────────────────────────────

	/** Persist a message to the session file. */
	append(msg: SessionMessage): void {
		this.appendMessageEntry(msg);
	}

	appendMessageEntry(msg: SessionMessage): void {
		this.appendEntry({
			type: "message",
			id: msg.entryId ?? randomUUID(),
			parentId: msg.parentId,
			timestamp: msg.timestamp ?? Date.now(),
			message: msg,
		});
	}

	appendModelChange(model: string): void {
		this.appendEntry({
			type: "model_change",
			id: randomUUID(),
			timestamp: Date.now(),
			model,
		});
		this.appendSettingsChange("model", model);
	}

	appendThinkingLevelChange(thinkingLevel: string): void {
		this.appendEntry({
			type: "thinking_level_changed",
			id: randomUUID(),
			timestamp: Date.now(),
			thinkingLevel,
		});
		this.appendSettingsChange("thinking_level", thinkingLevel);
	}

	appendSettingsChange(
		key: string,
		value: string | null,
		previousValue?: string | null,
	): void {
		this.appendEntry({
			type: "settings_change",
			id: randomUUID(),
			timestamp: Date.now(),
			key,
			value,
			previousValue,
		});
	}

	appendActiveToolsChange(activeToolNames: string[]): void {
		this.appendEntry({
			type: "active_tools_change",
			id: randomUUID(),
			timestamp: Date.now(),
			activeToolNames,
		});
	}

	appendCompaction(
		summary: string,
		tokensBefore: number,
		firstKeptEntryId?: string,
		snapcompact?: Record<string, unknown>,
	): void {
		this.appendEntry({
			type: "compaction",
			id: randomUUID(),
			timestamp: Date.now(),
			summary,
			firstKeptEntryId,
			tokensBefore,
			...(snapcompact ? { snapcompact } : {}),
		});
	}

	appendBranchSummary(summary: string, fromId?: string): void {
		this.appendEntry({
			type: "branch_summary",
			id: randomUUID(),
			timestamp: Date.now(),
			summary,
			fromId,
		});
	}

	appendLabel(targetId: string, label?: string): void {
		this.appendEntry({
			type: "label",
			id: randomUUID(),
			timestamp: Date.now(),
			targetId,
			label,
		});
	}

	appendCustom<T>(customType: string, data: T): void {
		this.appendEntry({
			type: "custom",
			id: randomUUID(),
			timestamp: Date.now(),
			customType,
			data,
		});
	}

	appendEntry(entry: SessionEntry): void {
		const previousLeaf = this.activeLeafId;
		if (!entry.parentId) {
			entry.parentId = this.activeLeafId;
		}
		if (entry.type === "message") {
			entry.message.entryId = entry.id;
			entry.message.parentId = entry.parentId;
		}
		this.appendJournalEntry(entry);
		this.activeLeafId = entry.id;
		this.messageCount++;
		this.lastActivity = Date.now();
		if (entry.parentId !== previousLeaf) {
			this.refreshPreview();
		} else if (
			!this.preview &&
			entry.type === "message" &&
			entry.message.role === "user"
		) {
			this.preview = entry.message.content?.slice(0, 240) ?? "";
		}
		this.scheduleMetaUpdate();
		// Schedule the coalesced flush after the in-memory state has advanced,
		// so a same-entry fast-path flush reads the updated metadata.
		this.scheduleFlush();
	}

	/**
	 * Force-durable: fsync the journal and write any pending metadata
	 * synchronously, cancelling the coalesced flush timer. Callers that need
	 * the journal on stable storage before continuing (e.g. before fork,
	 * truncate, or handing the file to another process) call this.
	 *
	 * Safe to call when there is nothing pending; safe to call repeatedly.
	 */
	flush(): void {
		try {
			this.cancelFlushTimer();
			if (this.pendingJournalBytes > 0) {
				if (this.journalFd !== null) {
					// Fsync through the cached append handle — no open/close.
					fsyncSync(this.journalFd);
					// Release the handle so the next burst re-opens the file:
					// a file deleted or replaced between flushes is picked up by
					// the next append instead of writing into a stale inode
					// (writes through an open fd to an unlinked file succeed).
					this.dropJournalFd();
				} else if (existsSync(this.filePath)) {
					this.syncFile(this.filePath);
				}
			}
			this.pendingJournalBytes = 0;
			if (this.metaDirty) {
				this.updateMeta();
			}
		} catch (error) {
			this.reportDurability("degraded", error);
			throw error;
		}
		if (this.durabilityError) this.reportDurability("recovered");
	}

	private reportDurability(
		status: SessionDurabilityDiagnostic["status"],
		cause?: unknown,
	): void {
		const error =
			cause instanceof Error
				? cause
				: cause === undefined
					? undefined
					: new Error(String(cause));
		const wasDegraded = this.durabilityError !== undefined;
		this.durabilityError = error;
		if (status === "degraded" && wasDegraded) return;
		try {
			durabilityChannel.publish({
				sessionId: this.sessionId,
				status,
				...(error ? { error } : {}),
			});
			this.onDurabilityChange?.({
				sessionId: this.sessionId,
				status,
				...(error ? { error } : {}),
			});
		} catch {
			// Diagnostics must not affect durability or retry behavior.
		}
	}

	/**
	 * Flush pending journal bytes and metadata, then release the cached
	 * append handle. Idempotent; safe to call repeatedly.
	 */
	close(): void {
		this.flush();
		this.dropJournalFd();
	}

	/** Load all messages from the session file. */
	load(): SessionMessage[] {
		return this.getPathToRootEntries()
			.filter((entry): entry is MessageSessionEntry => entry.type === "message")
			.map(entry => entry.message);
	}

	loadEntries(): SessionEntry[] {
		if (!existsSync(this.filePath)) return [];
		const content = readFileSync(this.filePath, "utf8");
		if (!content) return [];
		const lines = content.split("\n");
		const entries: SessionEntry[] = [];
		for (let index = 0; index < lines.length; index++) {
			const line = lines[index];
			if (!line?.trim()) continue;
			try {
				entries.push(this.parseEntryLine(line));
			} catch (error) {
				const isTruncatedTail =
					index === lines.length - 1 && !content.endsWith("\n");
				if (isTruncatedTail) {
					const validPrefix = lines.slice(0, index).join("\n");
					truncateSync(
						this.filePath,
						Buffer.byteLength(validPrefix ? `${validPrefix}\n` : ""),
					);
					this.syncFile(this.filePath);
					break;
				}
				throw new SessionCorruptionError(
					`Invalid session entry at line ${index + 1}`,
					this.filePath,
					index + 1,
					{ cause: error },
				);
			}
		}
		return entries;
	}

	buildContext(): SessionContext {
		const entries = this.getPathToRootEntries();
		const labels = new Map<string, string>();
		const settings = new Map<string, string | null>();
		const context: SessionContext = { messages: [], labels, settings };
		let lastCompaction: CompactionSessionEntry | undefined;
		for (const entry of entries) {
			if (entry.type === "model_change") {
				context.model = entry.model;
				settings.set("model", entry.model);
			} else if (entry.type === "thinking_level_changed") {
				context.thinkingLevel = entry.thinkingLevel;
				settings.set("thinking_level", entry.thinkingLevel);
			} else if (entry.type === "settings_change") {
				settings.set(entry.key, entry.value);
				if (entry.key === "model" && entry.value) context.model = entry.value;
				if (entry.key === "thinking_level" && entry.value) {
					context.thinkingLevel = entry.value;
				}
			} else if (entry.type === "active_tools_change") {
				context.activeToolNames = [...entry.activeToolNames];
			} else if (entry.type === "label") {
				if (entry.label) labels.set(entry.targetId, entry.label);
				else labels.delete(entry.targetId);
			} else if (entry.type === "compaction") {
				lastCompaction = entry;
			}
		}

		if (lastCompaction?.snapcompact) {
			// A snapcompact archive restores as a compaction summary so the
			// provider conversion re-attaches its frames and archived text.
			context.messages.push({
				role: "compactionSummary",
				content: lastCompaction.summary,
				snapcompact: lastCompaction.snapcompact,
				timestamp: lastCompaction.timestamp,
				entryId: lastCompaction.id,
				parentId: lastCompaction.parentId,
			} as unknown as SessionMessage);
		} else if (lastCompaction) {
			context.messages.push({
				role: "system",
				content: `<compaction_summary>${lastCompaction.summary}</compaction_summary>`,
				timestamp: lastCompaction.timestamp,
				entryId: lastCompaction.id,
				parentId: lastCompaction.parentId,
			});
		}
		const compactionIndex = lastCompaction
			? entries.indexOf(lastCompaction)
			: -1;
		const keptStartIndex = lastCompaction?.firstKeptEntryId
			? entries.findIndex(entry => entry.id === lastCompaction.firstKeptEntryId)
			: -1;
		const contextEntries = lastCompaction
			? [
					...(keptStartIndex >= 0
						? entries.slice(keptStartIndex, compactionIndex)
						: []),
					...entries.slice(compactionIndex + 1),
				]
			: entries;
		for (const entry of contextEntries) {
			if (entry.type === "message") {
				context.messages.push(entry.message);
			} else if (entry.type === "branch_summary") {
				context.messages.push({
					role: "assistant",
					content: `Branch summary: ${entry.summary}`,
					timestamp: entry.timestamp,
					entryId: entry.id,
					parentId: entry.parentId,
				});
			}
		}
		return context;
	}

	// ── Metadata ────────────────────────────────────────────────────────

	getMeta(): SessionMeta {
		if (!existsSync(this.metaPath)) {
			this.init();
		}
		return JSON.parse(readFileSync(this.metaPath, "utf8"));
	}

	setName(name: string): void {
		this.name = name;
		this.updateMeta();
	}

	get dirPath(): string {
		return this.dir;
	}

	getCwd(): string | undefined {
		return this.cwd;
	}

	// ── Cleanup ─────────────────────────────────────────────────────────

	/** Remove the session directory and its conversation data. */
	clear(): void {
		this.cancelFlushTimer();
		this.dropJournalFd();
		this.pendingJournalBytes = 0;
		this.metaDirty = false;
		if (existsSync(this.dir)) {
			rmSync(this.dir, { recursive: true, force: true });
		}
	}

	/** Get the path of entries from root to the last message (tree traversal). */
	getPathToRoot(): SessionMessage[] {
		return this.getPathToRootEntries()
			.filter((entry): entry is MessageSessionEntry => entry.type === "message")
			.map(entry => entry.message);
	}

	getPathToRootEntries(): SessionEntry[] {
		const entries = this.loadEntries();
		if (entries.length === 0) return [];

		const byId = new Map<string, SessionEntry>();
		for (const entry of entries) {
			byId.set(entry.id, entry);
		}

		const path: SessionEntry[] = [];
		let currentId: string | undefined = this.activeLeafId ?? entries.at(-1)?.id;
		const seen = new Set<string>();

		while (currentId && !seen.has(currentId)) {
			seen.add(currentId);
			const entry = byId.get(currentId);
			if (!entry) break;
			path.unshift(entry);
			currentId = entry.parentId;
		}

		return path;
	}

	/** Get last entryId in the session. */
	getLeafEntryId(): string | undefined {
		return this.activeLeafId;
	}

	checkout(entryId?: string): void {
		if (entryId && !this.loadEntries().some(entry => entry.id === entryId))
			throw new Error(`Cannot checkout unknown session entry ${entryId}`);
		this.activeLeafId = entryId;
		this.refreshPreview();
		this.lastActivity = Date.now();
		this.updateMeta();
	}

	/** Truncate the session file (keep only recent messages). */
	truncate(keepLast: number): void {
		if (!Number.isSafeInteger(keepLast) || keepLast < 0) {
			throw new RangeError(
				"Retained message count must be a non-negative safe integer.",
			);
		}
		this.flush();
		const messages = this.load();
		const truncated = keepLast === 0 ? [] : messages.slice(-keepLast);
		const entries: MessageSessionEntry[] = [];
		for (const message of truncated) {
			const id = message.entryId ?? randomUUID();
			const parentId = entries.at(-1)?.id;
			entries.push({
				type: "message",
				id,
				parentId,
				timestamp: message.timestamp,
				message: { ...message, entryId: id, parentId },
			});
		}
		this.messageCount = truncated.length;
		this.writeFileAtomically(
			this.filePath,
			`${entries
				.map(entry => JSON.stringify(entry satisfies MessageSessionEntry))
				.join("\n")}\n`,
		);
		// flush() (first line) has already released the append handle, so the
		// atomic rewrite below cannot orphan a cached fd on the old inode.
		this.activeLeafId = entries.at(-1)?.id;
		this.refreshPreview();
		this.lastActivity = Date.now();
		this.updateMeta();
	}

	// ── Internals ───────────────────────────────────────────────────────

	private buildMeta(): SessionMeta {
		return {
			id: this.sessionId,
			createdAt: this.createdAt,
			messageCount: this.messageCount,
			lastActivity: this.lastActivity,
			name: this.name,
			preview: this.preview,
			cwd: this.cwd,
			parentId: this.parentId,
			activeLeafId: this.activeLeafId,
			version: this.version,
		};
	}

	private updateMeta(): void {
		this.writeMetaAtomically(this.buildMeta());
		this.metaDirty = false;
	}

	/** Coalesce per-entry metadata writes into the next journal flush. */
	private scheduleMetaUpdate(): void {
		this.metaDirty = true;
	}

	private appendJournalEntry(entry: SessionEntry): void {
		const line = `${JSON.stringify(entry)}\n`;
		let fd: number;
		try {
			fd = this.openJournalFd();
			appendFileSync(fd, line, "utf8");
		} catch (error) {
			// The journal's directory may have been removed from under the
			// cached handle (open() throws ENOENT when the directory is
			// gone). Rebuild it and retry once; any other failure is real.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			this.dropJournalFd();
			mkdirSync(dirname(this.filePath), { recursive: true });
			fd = this.openJournalFd();
			appendFileSync(fd, line, "utf8");
		}
		// The write is synchronous (process-crash durable); the fsync is
		// coalesced into a burst by the caller.
		this.pendingJournalBytes += Buffer.byteLength(line);
	}

	/** Lazily open (and cache) the journal's append handle. */
	private openJournalFd(): number {
		if (this.journalFd !== null) return this.journalFd;
		this.journalFd = openSync(this.filePath, "a", 0o600);
		return this.journalFd;
	}

	/** Close the cached journal handle, if any. Idempotent. */
	private dropJournalFd(): void {
		if (this.journalFd === null) return;
		const fd = this.journalFd;
		this.journalFd = null;
		try {
			closeSync(fd);
		} catch {
			// Already closed (e.g. the process is tearing down); nothing to do.
		}
	}

	private scheduleFlush(): void {
		if (this.pendingJournalBytes >= this.maxPendingBytes) {
			this.flush();
			return;
		}
		if (!this.flushTimer) {
			this.flushTimer = setTimeout(() => {
				this.flushTimer = null;
				try {
					this.flush();
				} catch {
					// A flush failure is a durability degradation, not a reason
					// to kill the process; the next append retries.
				}
			}, this.flushDelayMs);
			// A durability flush must not keep the process alive.
			this.flushTimer.unref?.();
		}
	}

	private cancelFlushTimer(): void {
		if (!this.flushTimer) return;
		clearTimeout(this.flushTimer);
		this.flushTimer = null;
	}

	private writeMetaAtomically(meta: SessionMeta): void {
		this.writeFileAtomically(this.metaPath, JSON.stringify(meta));
	}

	private writeFileAtomically(filePath: string, contents: string): void {
		mkdirSync(dirname(filePath), { recursive: true });
		const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
		let descriptor: number | undefined;
		try {
			descriptor = openSync(temporaryPath, "wx", 0o600);
			writeFileSync(descriptor, contents, "utf8");
			fsyncSync(descriptor);
			closeSync(descriptor);
			descriptor = undefined;
			renameSync(temporaryPath, filePath);
			const directoryDescriptor = openSync(this.dir, "r");
			try {
				fsyncSync(directoryDescriptor);
			} finally {
				closeSync(directoryDescriptor);
			}
		} finally {
			if (descriptor !== undefined) closeSync(descriptor);
			if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
		}
	}

	private syncFile(filePath: string): void {
		const descriptor = openSync(filePath, "r");
		try {
			fsyncSync(descriptor);
		} finally {
			closeSync(descriptor);
		}
	}

	private reconcileMetaFromJournal(): void {
		const entries = this.loadEntries();
		const previewMissing = this.preview === undefined;
		if (previewMissing) this.refreshPreview(entries);
		if (entries.length === 0) {
			if (previewMissing) this.updateMeta();
			return;
		}
		const ids = new Set(entries.map(entry => entry.id));
		const countChanged = this.messageCount !== entries.length;
		const leafMissing = !this.activeLeafId || !ids.has(this.activeLeafId);
		if (!countChanged && !leafMissing) {
			if (previewMissing) this.updateMeta();
			return;
		}
		this.messageCount = entries.length;
		this.activeLeafId = entries.at(-1)?.id;
		this.refreshPreview(entries);
		this.lastActivity = Math.max(
			this.lastActivity,
			statSync(this.filePath).mtimeMs,
			...entries.map(entry => entry.timestamp),
		);
		this.updateMeta();
	}

	private refreshPreview(entries = this.loadEntries()): void {
		const byId = new Map(entries.map(entry => [entry.id, entry]));
		let current = this.activeLeafId ?? entries.at(-1)?.id;
		const seen = new Set<string>();
		this.preview = "";
		while (current && !seen.has(current)) {
			seen.add(current);
			const entry = byId.get(current);
			if (!entry) break;
			if (entry.type === "message" && entry.message.role === "user") {
				this.preview = entry.message.content?.slice(0, 240) ?? "";
			}
			current = entry.parentId;
		}
	}

	private parseEntryLine(line: string): SessionEntry {
		const parsed: unknown = JSON.parse(line);
		if (isValidSessionEntry(parsed)) return parsed;
		if (isRecord(parsed) && "type" in parsed) {
			throw new TypeError(
				`Invalid session entry of type ${String(parsed.type)}`,
			);
		}
		if (!parsed || typeof parsed !== "object") {
			throw new TypeError("Session entry must be an object");
		}
		const message = parsed as SessionMessage;
		if (typeof message.role !== "string") {
			throw new TypeError("Legacy session message must have a role");
		}
		const id = message.entryId ?? `${message.timestamp}`;
		return {
			type: "message",
			id,
			parentId: message.parentId,
			timestamp: message.timestamp ?? Date.now(),
			message: { ...message, entryId: id },
		};
	}

	private getMetaSilent(): SessionMeta | null {
		if (!existsSync(this.metaPath)) return null;
		try {
			const parsed: unknown = JSON.parse(readFileSync(this.metaPath, "utf8"));
			return isValidSessionMeta(parsed) ? parsed : null;
		} catch (_e: unknown) {
			return null;
		}
	}

	private migrateVersion(): void {
		// v1 → v2: add parentId to meta for fork support
		if (this.version < 2) {
			const meta = this.getMetaSilent();
			if (meta && !meta.parentId) {
				meta.parentId = undefined;
				this.writeMetaAtomically(meta);
			}
			this.version = 2;
		}
		if (this.version < 3) {
			const meta = this.getMetaSilent();
			this.activeLeafId = this.loadEntries().at(-1)?.id;
			if (meta) {
				meta.activeLeafId = this.activeLeafId;
				meta.version = 3;
				this.writeMetaAtomically(meta);
			}
			this.version = 3;
		}
	}
}

// ── Session Manager ─────────────────────────────────────────────────────
// Manages multiple JSONL Session journals (above): listing, loading,
// creating, forking, renaming, deleting — the sole backing store for the
// TUI's session browser (project-scoped by cwd).

export class SessionRegistry {
	private baseDir: string;

	constructor(config?: SessionConfig) {
		this.baseDir = join(config?.baseDir ?? DEFAULT_BASE_DIR, SESSIONS_DIR);
	}

	private allMeta(): SessionMeta[] {
		if (!existsSync(this.baseDir)) return [];
		const result: SessionMeta[] = [];
		for (const entry of readdirSync(this.baseDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			try {
				const value: unknown = JSON.parse(
					readFileSync(join(this.baseDir, entry.name, META_FILE), "utf8"),
				);
				if (isValidSessionMeta(value) && value.id === entry.name)
					result.push(value);
				else throw new Error("Invalid session metadata");
			} catch {
				// Exceptional repair only: healthy listings never open a journal.
				try {
					const session = this.getSession(entry.name);
					if (session) result.push(session.getMeta());
				} catch {
					// One corrupt session must not hide healthy sessions.
				}
			}
		}
		return result;
	}

	/** List metadata, newest-active first. Journal recovery happens when opened. */
	listSessions(options: SessionListOptions = {}): SessionMeta[] {
		return this.page(this.allMeta(), options);
	}

	/** List project sessions without loading their conversation histories.
	 * Legacy sessions acquire a cached preview when next opened.
	 */
	listSessionInfos(
		cwd: string,
		options: SessionListOptions = {},
	): SessionInfo[] {
		const resolvedCwd = resolve(cwd);
		return this.page(
			this.allMeta().filter(
				meta => meta.cwd && resolve(meta.cwd) === resolvedCwd,
			),
			options,
		).map(meta => ({ ...meta, preview: meta.preview ?? "" }));
	}

	private page(
		sessions: SessionMeta[],
		options: SessionListOptions,
	): SessionMeta[] {
		const offset = options.offset ?? 0;
		const limit = options.limit ?? sessions.length;
		if (
			!Number.isSafeInteger(offset) ||
			offset < 0 ||
			!Number.isSafeInteger(limit) ||
			limit < 0
		)
			throw new RangeError(
				"Session offset and limit must be non-negative safe integers.",
			);
		return sessions
			.sort(
				(a, b) => b.lastActivity - a.lastActivity || a.id.localeCompare(b.id),
			)
			.slice(offset, offset + limit);
	}

	/** Open an existing session by ID. Returns null if not found. */
	getSession(sessionId: string): SessionStore | null {
		const sessionDir = join(this.baseDir, sessionId);
		if (!existsSync(sessionDir) || !statSync(sessionDir).isDirectory())
			return null;
		return new SessionStore(sessionId, {
			baseDir: join(this.baseDir, ".."),
		});
	}

	/** Create a new session with a unique ID, scoped to a working directory. */
	createSession(cwd: string, name?: string): SessionStore {
		const sessionId = `session_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
		const session = new SessionStore(sessionId, {
			baseDir: join(this.baseDir, ".."),
			cwd,
		});
		if (name) session.setName(name);
		return session;
	}

	/** Rename a session. Returns false if the session doesn't exist. */
	renameSession(sessionId: string, name: string): boolean {
		const session = this.getSession(sessionId);
		if (!session) return false;
		session.setName(name);
		return true;
	}

	/** Delete a session by ID. Returns false if it didn't exist. */
	deleteSession(sessionId: string): boolean {
		const session = this.getSession(sessionId);
		if (!session) return false;
		session.clear();
		return true;
	}

	/** Delete all but the `keep` most recently active sessions for a cwd. Returns count deleted. */
	keepRecent(cwd: string, keep: number): number {
		if (!Number.isSafeInteger(keep) || keep < 0) {
			throw new RangeError(
				"Retained session count must be a non-negative safe integer.",
			);
		}
		const infos = this.listSessionInfos(cwd);
		const toDelete = infos.slice(keep);
		for (const info of toDelete) this.deleteSession(info.id);
		return toDelete.length;
	}

	/**
	 * Get the full session tree rooted at a given session ID.
	 * Returns an array of session IDs from root to leaf.
	 */
	getSessionTree(sessionId: string): SessionMeta[] {
		const tree: SessionMeta[] = [];
		let currentId: string | undefined = sessionId;

		while (currentId) {
			const session = this.getSession(currentId);
			if (!session) break;
			const meta = session.getMeta();
			tree.push(meta);
			currentId = meta.parentId;
		}

		return tree.reverse();
	}
}
