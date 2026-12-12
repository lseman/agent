import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { GoalState } from "./goal-tracker.ts";

export interface GoalPersistence {
	load(sessionId: string): Promise<GoalState | null>;
	save(sessionId: string, state: GoalState | null): Promise<void>;
}

/** Atomic, session-scoped goal snapshots; arbitrary session IDs cannot escape the directory. */
export class GoalStore implements GoalPersistence {
	private pending: Promise<void> = Promise.resolve();
	constructor(private readonly directory: string) {}
	private file(sessionId: string): string {
		return path.join(
			this.directory,
			`${createHash("sha256").update(sessionId).digest("hex")}.json`,
		);
	}
	async load(sessionId: string): Promise<GoalState | null> {
		await this.pending;
		let text: string;
		try {
			text = await readFile(this.file(sessionId), "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		}
		const input: unknown = JSON.parse(text);
		if (!input || typeof input !== "object")
			throw new Error("Invalid saved goal");
		const state = input as Partial<GoalState>;
		const statuses = [
			"active",
			"paused",
			"achieved",
			"cancelled",
			"limit_reached",
		];
		if (
			typeof state.id !== "string" ||
			typeof state.condition !== "string" ||
			!state.condition.trim() ||
			state.condition.length > 4000 ||
			!statuses.includes(state.status ?? "") ||
			!Number.isSafeInteger(state.turnCount) ||
			(state.turnCount ?? -1) < 0 ||
			!Number.isFinite(state.startedAt) ||
			!Number.isSafeInteger(state.maxTurns) ||
			(state.maxTurns ?? 0) < 1
		)
			throw new Error("Invalid saved goal");
		const hasCheckpoint =
			state.lastEvaluationReason !== undefined ||
			state.lastEvaluatedTurn !== undefined;
		if (
			hasCheckpoint &&
			(typeof state.lastEvaluationReason !== "string" ||
				state.lastEvaluationReason.length > 4000 ||
				!Number.isSafeInteger(state.lastEvaluatedTurn) ||
				(state.lastEvaluatedTurn ?? -1) < 0 ||
				(state.lastEvaluatedTurn ?? Infinity) > (state.turnCount ?? 0))
		)
			throw new Error("Invalid saved goal checkpoint");
		return {
			id: state.id,
			condition: state.condition,
			status: state.status as GoalState["status"],
			turnCount: state.turnCount as number,
			maxTurns: state.maxTurns,
			startedAt: state.startedAt as number,
			...(hasCheckpoint
				? {
						lastEvaluationReason: state.lastEvaluationReason,
						lastEvaluatedTurn: state.lastEvaluatedTurn,
					}
				: {}),
			...(typeof state.lastReason === "string"
				? { lastReason: state.lastReason }
				: {}),
			...(Number.isFinite(state.achievedAt)
				? { achievedAt: state.achievedAt }
				: {}),
		};
	}
	save(sessionId: string, state: GoalState | null): Promise<void> {
		const file = this.file(sessionId);
		const snapshot = state ? JSON.stringify(state) : null;
		const writing = this.pending.then(async () => {
			if (snapshot === null) {
				await rm(file, { force: true });
				return;
			}
			await mkdir(this.directory, { recursive: true });
			const temporary = `${file}.${randomUUID()}.tmp`;
			try {
				const handle = await open(temporary, "wx", 0o600);
				try {
					await handle.writeFile(snapshot);
					await handle.sync();
				} finally {
					await handle.close();
				}
				await rename(temporary, file);
			} finally {
				await rm(temporary, { force: true });
			}
		});
		this.pending = writing.catch(() => {});
		return writing;
	}
}
