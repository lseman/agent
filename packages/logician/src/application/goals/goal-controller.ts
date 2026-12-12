import type { RuntimeEvent } from "../../engine/contracts/events.ts";
import type { Message } from "../../engine/index.ts";
import { CancellationScope } from "../../engine/lifecycle/cancellation-scope.ts";
import { buildGoalWorkInstruction } from "../../features/commands/goal-prompts.ts";
import type { GoalPersistence } from "../../features/commands/goal-store.ts";
import {
	type GoalState,
	GoalTracker,
} from "../../features/commands/goal-tracker.ts";
import { goalEvidence } from "./goal-evaluator.ts";

export interface GoalControllerDependencies {
	sessionId: string;
	/** Wall-clock bound for one independent completion check (default: 15 seconds). */
	evaluationTimeoutMs?: number;
	store: GoalPersistence;
	messages: () => readonly Message[];
	waitForIdle: (signal: AbortSignal) => Promise<void>;
	runTurn: (
		message: string,
		signal: AbortSignal,
	) => Promise<undefined | { status: string; summary?: string }>;
	evaluate: (
		condition: string,
		evidence: string,
		signal: AbortSignal,
	) => Promise<{ met: boolean; reason: string }>;
	emit: (event: RuntimeEvent) => void;
}

/** Owns one session's goal loop, evaluation, persistence, and cancellation. */
export class GoalController {
	readonly tracker = new GoalTracker();
	private sessionId: string;
	private controller?: AbortController;
	private readonly running = new Set<Promise<void>>();
	private saving: Promise<void> = Promise.resolve();
	private ready: Promise<void> = Promise.resolve();
	private suppressSave = false;
	private closed = false;
	private version = 0;
	private readonly evaluationTimeoutMs: number;
	private persistenceWarning = false;
	constructor(private readonly deps: GoalControllerDependencies) {
		this.evaluationTimeoutMs = deps.evaluationTimeoutMs ?? 15_000;
		if (
			!Number.isSafeInteger(this.evaluationTimeoutMs) ||
			this.evaluationTimeoutMs < 1 ||
			this.evaluationTimeoutMs > 2_147_483_647
		)
			throw new RangeError(
				"Goal evaluation timeout must be an integer from 1 to 2147483647 ms",
			);
		this.sessionId = deps.sessionId;
		this.tracker.subscribe(state => this.persist(state));
		this.ready = this.restoreSession(this.sessionId, this.version);
	}

	async command(raw: string): Promise<void> {
		if (this.closed) throw new Error("Runtime has stopped accepting goals");
		let ready: Promise<void>;
		do {
			ready = this.ready;
			await ready;
		} while (ready !== this.ready);
		if (this.closed) return;
		const args = raw.replace(/^\/goal(?:\s+|$)/i, "").trim();
		if (!args || args.toLowerCase() === "status") {
			this.notice("Goal", this.status());
			return;
		}
		if (args.toLowerCase() === "pause") {
			this.pause();
			await this.wait();
			await this.saving;
			return;
		}
		if (args.toLowerCase() === "clear") {
			this.invalidate();
			this.tracker.clear();
			this.notice("Goal cleared", "Automatic goal continuation stopped.");
			await this.wait();
			await this.saving;
			return;
		}
		if (args.toLowerCase() === "resume") {
			if (!this.tracker.resume())
				throw new Error(
					"No resumable paused goal, or its turn budget is exhausted. Use /goal <objective> to start a new budget.",
				);
		} else {
			const parsed = GoalTracker.parseCondition(args.replace(/^set\s+/i, ""));
			// Validate before replacing an existing goal.
			const candidate = new GoalTracker();
			candidate.set(parsed.condition, parsed.maxTurns);
			this.invalidate();
			this.tracker.set(parsed.condition, parsed.maxTurns);
		}
		const version = this.version;
		const accepted = this.tracker.getState();
		await this.saving;
		if (
			version !== this.version ||
			!accepted ||
			!this.tracker.isCurrent(accepted) ||
			this.closed
		)
			return;
		this.notice("Goal started", this.status());
		this.launch();
	}

	pause(reason = "Paused by the user. Use /goal resume to continue."): void {
		this.invalidate();
		const active = this.tracker.isActive();
		this.tracker.pause(reason);
		if (active) this.notice("Goal paused", reason, "warn");
	}
	closeAdmission(): void {
		this.closed = true;
		this.pause(
			"Runtime stopped. Use /goal resume after restoring this session.",
		);
	}
	async wait(): Promise<void> {
		await Promise.all([...this.running]);
	}
	async flush(): Promise<void> {
		await this.saving;
	}
	isRunning(): boolean {
		return this.running.size > 0;
	}

	switchSession(sessionId: string): void {
		if (sessionId === this.sessionId) return;
		this.pause(
			"Conversation changed. Use /goal resume when returning to this session.",
		);
		const version = ++this.version;
		this.sessionId = sessionId;
		this.suppressSave = true;
		this.tracker.clear();
		this.suppressSave = false;
		this.ready = this.restoreSession(sessionId, version);
	}

	private restoreSession(sessionId: string, version: number): Promise<void> {
		return this.saving
			.then(() => this.deps.store.load(sessionId))
			.then(state => {
				if (version !== this.version || this.closed) return;
				this.tracker.restore(state);
			})
			.catch(error => {
				if (version === this.version && !this.closed)
					this.notice("Goal restore failed", this.errorText(error), "error");
			});
	}

	private invalidate(): void {
		this.version++;
		this.controller?.abort();
		this.controller = undefined;
	}
	private launch(): void {
		this.controller?.abort();
		const controller = new AbortController();
		this.controller = controller;
		const state = this.tracker.getState();
		if (!state) return;
		const work = this.run(state, controller.signal)
			.catch(error => {
				if (controller.signal.aborted || !this.tracker.isCurrent(state)) return;
				this.tracker.pause(
					`Goal work stopped: ${this.errorText(error)}. Use /goal resume to retry.`,
				);
				this.notice(
					"Goal paused",
					this.tracker.getState()?.lastReason ?? "Goal work failed.",
					"error",
				);
			})
			.finally(() => {
				this.running.delete(work);
			});
		this.running.add(work);
	}

	private async run(initial: GoalState, signal: AbortSignal): Promise<void> {
		let instruction = buildGoalWorkInstruction(initial);
		while (!signal.aborted && this.tracker.isCurrent(initial)) {
			await this.deps.waitForIdle(signal);
			signal.throwIfAborted();
			const state = this.tracker.getState();
			if (state?.maxTurns !== undefined && state.turnCount >= state.maxTurns) {
				this.tracker.recordEvaluation(false, "Turn budget exhausted.", {
					turnRecorded: true,
				});
				return;
			}
			this.tracker.recordTurn();
			// Persist the admitted attempt before it can perform external work.
			await this.saving;
			signal.throwIfAborted();
			if (!this.tracker.isCurrent(initial)) return;
			const outcome = await this.deps.runTurn(instruction, signal);
			signal.throwIfAborted();
			if (
				outcome &&
				["needs_input", "blocked", "failed", "cancelled"].includes(
					outcome.status,
				)
			) {
				const reason = `Agent ${outcome.status}: ${outcome.summary ?? "Resolve the blocker before resuming this goal."}`;
				this.tracker.pause(reason);
				this.notice("Goal paused", reason, "warn");
				return;
			}
			let evaluated = false;
			for (let attempt = 0; attempt < 3 && !signal.aborted; attempt++) {
				await this.deps.waitForIdle(signal);
				signal.throwIfAborted();
				const evidence = goalEvidence(this.deps.messages());
				this.notice("Goal evaluating", `Checking: ${initial.condition}`);
				const evaluation = new CancellationScope({
					operation: "Goal evaluation",
					parent: signal,
					timeoutMs: this.evaluationTimeoutMs,
				});
				const result = await evaluation.run(evaluationSignal =>
					this.deps.evaluate(initial.condition, evidence, evaluationSignal),
				);
				await this.deps.waitForIdle(signal);
				signal.throwIfAborted();
				if (!this.tracker.isCurrent(initial)) return;
				if (evidence !== goalEvidence(this.deps.messages())) continue;
				this.tracker.recordEvaluation(result.met, result.reason, {
					turnRecorded: true,
				});
				await this.saving;
				signal.throwIfAborted();
				const state = this.tracker.getState();
				this.notice(
					result.met
						? "Goal achieved"
						: state?.status === "limit_reached"
							? "Goal turn limit reached"
							: "Goal continuing",
					result.reason,
					result.met ? "success" : "info",
				);
				evaluated = true;
				instruction = buildGoalWorkInstruction(state ?? initial, true);
				break;
			}
			if (!evaluated && !signal.aborted) {
				this.tracker.pause(
					"Conversation kept changing during evaluation. Use /goal resume when ready.",
				);
				return;
			}
		}
	}

	private persist(state: GoalState | null): void {
		if (this.suppressSave) return;
		const sessionId = this.sessionId;
		this.saving = this.saving
			.then(() => this.deps.store.save(sessionId, state))
			.then(() => {
				this.persistenceWarning = false;
			})
			.catch(error => {
				const reason = `Goal persistence failed: ${this.errorText(error)}. Restore storage access, then use /goal resume.`;
				if (
					sessionId === this.sessionId &&
					state?.id !== undefined &&
					this.tracker.getState()?.id === state.id &&
					this.tracker.isActive()
				) {
					this.invalidate();
					this.tracker.pause(reason);
				}
				if (!this.persistenceWarning) {
					this.persistenceWarning = true;
					this.notice("Goal persistence unavailable", reason, "error");
				}
			});
	}
	private status(): string {
		const state = this.tracker.getState();
		return state
			? `${state.status}: ${state.condition}\nTurns: ${state.turnCount} / ${state.maxTurns ?? 50}${state.lastReason ? `\n${state.lastReason}` : ""}`
			: "No goal set. Use /goal <objective>.";
	}
	private notice(
		label: string,
		text: string,
		level: "info" | "warn" | "error" | "success" = "info",
	): void {
		this.deps.emit({ type: "notice", label, text, level });
	}
	private errorText(error: unknown): string {
		return error instanceof Error ? error.message : String(error);
	}
}
