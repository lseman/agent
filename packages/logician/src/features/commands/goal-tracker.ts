import { randomUUID } from "node:crypto";
import { notifyObserver } from "../../engine/lifecycle/observers.ts";
import { GOAL_EVALUATOR_SYSTEM_PROMPT } from "./goal-prompts.ts";

export { GOAL_EVALUATOR_SYSTEM_PROMPT } from "./goal-prompts.ts";

// ── Goal Manager ────────────────────────────────────────────────────────────────
// Codex-style /goal: set a completion condition, evaluator checks after each turn.
// Loop runs until condition met or turn/time limit reached.

export type GoalStatus =
	| "idle"
	| "active"
	| "paused"
	| "achieved"
	| "cancelled"
	| "limit_reached";

export interface GoalState {
	readonly id?: string;
	readonly condition: string;
	readonly status: GoalStatus;
	readonly turnCount: number;
	readonly maxTurns?: number;
	readonly startedAt: number;
	readonly achievedAt?: number;
	readonly lastReason?: string;
	readonly lastEvaluationReason?: string;
	readonly lastEvaluatedTurn?: number;
}

export type GoalAction =
	| { type: "set"; condition: string; maxTurns?: number }
	| { type: "clear" };

export type GoalStateHandler = (state: Readonly<GoalState> | null) => void;

const DEFAULT_MAX_TURNS = 50;

export class GoalTracker {
	private state: GoalState | null = null;
	private onStateChange?: GoalStateHandler;
	private readonly listeners = new Set<GoalStateHandler>();

	setOnStateChange(cb: GoalStateHandler): void {
		this.onStateChange = cb;
	}

	subscribe(callback: GoalStateHandler): () => void {
		this.listeners.add(callback);
		return () => this.listeners.delete(callback);
	}
	clear(): void {
		this.state = null;
		this.notify();
	}
	pause(reason = "Paused by the user."): void {
		if (this.state?.status !== "active") return;
		this.state = { ...this.state, status: "paused", lastReason: reason };
		this.notify();
	}
	resume(): boolean {
		if (
			this.state?.status !== "paused" ||
			(this.state.maxTurns !== undefined &&
				this.state.turnCount >= this.state.maxTurns)
		)
			return false;
		this.state = { ...this.state, status: "active" };
		this.notify();
		return true;
	}
	restore(state: GoalState | null): void {
		this.state = state
			? {
					...state,
					status: state.status === "active" ? "paused" : state.status,
					...(state.status === "active"
						? { lastReason: "Restored goal. Use /goal resume to continue." }
						: {}),
				}
			: null;
		this.notify();
	}
	isCurrent(state: GoalState): boolean {
		return (
			state.id !== undefined &&
			this.state?.id === state.id &&
			this.state.status === "active"
		);
	}

	/** Start a goal; its runtime controller owns execution and evaluation. */
	set(condition: string, maxTurns?: number): void {
		const normalized = condition.trim();
		if (!normalized) throw new Error("Goal condition cannot be empty");
		if (normalized.length > 4000)
			throw new Error("Goal condition must be ≤4000 characters");

		if (
			maxTurns !== undefined &&
			(!Number.isSafeInteger(maxTurns) || maxTurns < 1)
		)
			throw new Error("Goal turn limit must be a positive safe integer");
		const now = Date.now();
		this.state = {
			id: randomUUID(),
			condition: normalized,
			status: "active",
			turnCount: 0,
			maxTurns: maxTurns ?? DEFAULT_MAX_TURNS,
			startedAt: now,
		};
		this.notify();
	}

	/** Stop and cancel the active goal. */
	cancel(): void {
		if (this.state) {
			this.state = { ...this.state, status: "cancelled" };
			this.notify();
		}
	}

	/** Mark goal as achieved. */
	achieve(reason: string): void {
		if (!this.state) return;
		const now = Date.now();
		this.state = {
			...this.state,
			status: "achieved",
			achievedAt: now,
			lastReason: reason,
		};
		this.notify();
	}

	/** Record one completed evaluator pass without cancelling an unmet goal. */
	recordTurn(): void {
		if (this.state?.status !== "active") return;
		this.state = { ...this.state, turnCount: this.state.turnCount + 1 };
		this.notify();
	}

	recordEvaluation(
		met: boolean,
		reason: string,
		options: { turnRecorded?: boolean } = {},
	): void {
		if (this.state?.status !== "active") return;
		const turnCount = this.state.turnCount + (options.turnRecorded ? 0 : 1);
		this.state = {
			...this.state,
			lastEvaluationReason: reason.slice(0, 4000),
			lastEvaluatedTurn: turnCount,
		};
		if (met) {
			this.state = { ...this.state, turnCount };
			this.achieve(reason);
			return;
		}
		if (this.state.maxTurns && turnCount >= this.state.maxTurns) {
			this.state = {
				...this.state,
				turnCount,
				status: "limit_reached",
				lastReason: `Reached ${this.state.maxTurns} turn limit: ${reason}`,
			};
			this.notify();
			return;
		}
		this.state = { ...this.state, turnCount, lastReason: reason };
		this.notify();
	}

	isActive(): boolean {
		return this.state?.status === "active";
	}

	isSet(): boolean {
		return this.state !== null;
	}

	getState(): Readonly<GoalState> | null {
		return this.state ? Object.freeze({ ...this.state }) : null;
	}

	handleAction(action: GoalAction): void {
		if (action.type === "set") this.set(action.condition, action.maxTurns);
		else if (action.type === "clear") this.clear();
	}

	/** Parse a condition string, extracting optional "or stop after N turns" clause. */
	static parseCondition(text: string): {
		condition: string;
		maxTurns?: number;
	} {
		const turnMatch = text.match(/\bor\s+stop\s+after\s+(\d+)\s+turns?\s*$/i);
		const maxTurns = turnMatch ? Number(turnMatch[1]) : undefined;
		const condition = turnMatch
			? text.replace(turnMatch[0], "").trim()
			: text.trim();
		return { condition, maxTurns };
	}

	private notify(): void {
		const state = this.getState();
		for (const callback of [this.onStateChange, ...this.listeners]) {
			notifyObserver(callback, state);
		}
	}

	/** Build the evaluator prompt from condition + conversation snapshot. */
	static buildEvaluatorPrompt(
		condition: string,
		conversationSnapshot: string,
	): string {
		return `${GOAL_EVALUATOR_SYSTEM_PROMPT}\n\n---\n\nGoal condition:\n${condition}\n\n---\n\nConversation so far:\n${conversationSnapshot}\n\n---\n\nEvaluate the condition against the conversation above.`;
	}

	/** Parse evaluator response: "YES: reason" or "NO: reason". */
	static parseEvaluatorResponse(response: string): {
		met: boolean;
		reason: string;
	} {
		const decision = /^(YES|NO):[ \t]*(\S[^\r\n]*)$/i.exec(response.trim());
		if (!decision)
			return {
				met: false,
				reason:
					"Evaluator did not return a clear, single-line YES/NO decision.",
			};
		return {
			met: decision[1]?.toUpperCase() === "YES",
			reason: decision[2] ?? "Condition not yet met.",
		};
	}
}
