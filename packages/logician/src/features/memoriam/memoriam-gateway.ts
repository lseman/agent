/** Explicit memory operations and SDK worker lifecycle. */

import type {
	CompressedObservation,
	ExportData,
	MemoriamSdkConfig,
	Memory,
	Session,
} from "./worker.ts";
import { MemoriamWorker } from "./worker.ts";

/** Owns explicit Memoriam operations, enablement, and worker lifecycle. */
export class MemoriamGateway {
	private readonly worker: MemoriamWorker;
	private enabled: boolean;

	constructor(options: MemoriamSdkConfig = {}) {
		this.worker = new MemoriamWorker(options);
		this.enabled = options.mode === "sdk";
	}

	isEnabled(): boolean {
		return this.enabled;
	}

	setEnabled(enabled: boolean): void {
		this.enabled = enabled;
		if (!enabled) this.worker.close();
	}

	// ── Session operations ────────────────────────────────────────────────

	async createSession(
		id: string,
		name: string,
		project: string,
		cwd: string,
	): Promise<Session> {
		this.assertEnabled();
		return this.worker.createSession(id, name, project, cwd);
	}

	async getSession(id: string): Promise<Session | null> {
		this.assertEnabled();
		return this.worker.getSession(id);
	}

	async listSessions(query?: Record<string, unknown>): Promise<Session[]> {
		this.assertEnabled();
		return this.worker.listSessions(query ?? null);
	}

	async updateSession(
		id: string,
		updates: Record<string, unknown>,
	): Promise<Session | null> {
		this.assertEnabled();
		return this.worker.updateSession(id, updates);
	}

	async clearSessions(keepSessionId?: string | null): Promise<void> {
		this.assertEnabled();
		return this.worker.clearSessions(keepSessionId ?? null);
	}

	// ── Observation operations ────────────────────────────────────────────

	async observe(
		sessionId: string,
		hookType: string,
		opts?: {
			toolName?: string;
			toolInput?: unknown;
			toolOutput?: unknown;
			userPrompt?: string;
			raw?: unknown;
		},
	): Promise<CompressedObservation | null> {
		this.assertEnabled();
		return this.worker.observe(sessionId, hookType, opts);
	}

	async listObservations(
		sessionId: string,
		limit: number,
	): Promise<CompressedObservation[]> {
		this.assertEnabled();
		return this.worker.listObservations(sessionId, limit);
	}

	async searchObservations(query: string, limit: number): Promise<unknown[]> {
		this.assertEnabled();
		return this.worker.searchObservations(query, limit);
	}

	async clearObservations(): Promise<number> {
		this.assertEnabled();
		return this.worker.clearObservations();
	}

	// ── Memory operations ─────────────────────────────────────────────────

	async createMemory(
		content: string,
		opts?: {
			type?: string;
			concepts?: string[];
			files?: string[];
			strength?: number;
			sessionIds?: string[];
		},
	): Promise<Memory> {
		this.assertEnabled();
		return this.worker.createMemory(content, opts ?? {});
	}

	async getMemory(id: string): Promise<Memory | null> {
		this.assertEnabled();
		return this.worker.getMemory(id);
	}

	async listMemories(query?: Record<string, unknown>): Promise<Memory[]> {
		this.assertEnabled();
		return this.worker.listMemories(query ?? null);
	}

	async removeMemory(id: string): Promise<boolean> {
		this.assertEnabled();
		return this.worker.removeMemory(id);
	}

	async recall(
		query: Record<string, unknown>,
		format: string,
	): Promise<string> {
		this.assertEnabled();
		return this.worker.recall(query, format);
	}

	async consolidate(sessionId: string): Promise<Memory[]> {
		this.assertEnabled();
		return this.worker.consolidate(sessionId);
	}

	// ── Retrieval ─────────────────────────────────────────────────────────

	async retrieve(
		sessionId: string,
		query: string,
		budget: number,
	): Promise<unknown> {
		this.assertEnabled();
		return this.worker.retrieve(sessionId, query, budget);
	}

	async getContext(
		sessionId: string,
		query: string,
		budget: number,
	): Promise<string> {
		this.assertEnabled();
		return this.worker.getContext(sessionId, query, budget);
	}

	// ── Working memory ───────────────────────────────────────────────────

	async autoTier(
		config?: Record<string, unknown>,
	): Promise<Record<string, string>> {
		this.assertEnabled();
		return this.worker.autoTier(config);
	}

	async autoForget(opts?: {
		ttlMs?: number;
		minImportance?: number;
		maxDeletes?: number;
	}): Promise<Record<string, unknown>> {
		this.assertEnabled();
		return this.worker.autoForget(opts);
	}

	// ── Relations ─────────────────────────────────────────────────────────

	async relate(
		sourceId: string,
		targetId: string,
		type: string,
		confidence: number,
	): Promise<unknown> {
		this.assertEnabled();
		return this.worker.relate(sourceId, targetId, type, confidence);
	}

	async getRelations(memoryId: string): Promise<unknown[]> {
		this.assertEnabled();
		return this.worker.getRelations(memoryId);
	}

	// ── Export / Import ───────────────────────────────────────────────────

	async exportData(): Promise<unknown> {
		this.assertEnabled();
		return this.worker.exportData();
	}

	async importData(data: ExportData, onConflict: string): Promise<unknown> {
		this.assertEnabled();
		return this.worker.importData(data, onConflict);
	}

	// ── Temporal reasoning ────────────────────────────────────────────────

	async temporalQuery(
		queryText: string,
		workspace?: string,
		queryTime?: string,
		budget?: number,
		limit?: number,
	): Promise<unknown[]> {
		this.assertEnabled();
		return this.worker.temporalQuery(
			queryText,
			workspace,
			queryTime,
			budget,
			limit,
		);
	}

	// ── Observability ─────────────────────────────────────────────────────

	async workerStats(): Promise<Record<string, unknown>> {
		this.assertEnabled();
		return this.worker.workerStats();
	}

	async workerHistory(
		limit: number,
		offset: number,
	): Promise<Record<string, unknown>> {
		this.assertEnabled();
		return this.worker.workerHistory(limit, offset);
	}

	close(): void {
		this.worker.close();
	}

	private assertEnabled(): void {
		if (!this.enabled) throw new Error("Memoriam SDK is not enabled");
	}
}
