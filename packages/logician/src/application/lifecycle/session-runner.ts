/** SessionRunner: stable API for agent turn orchestration.

 * Extracts the runMessage/continuation lifecycle from AgentBridge behind
 * a clean interface. The runner owns the turn lifecycle (begin/end),
 * session management —
 * exposing only the public operations AgentBridge needs.
 *
 * Public API:
 *   runner.submit(message)   → starts a full turn (runMessage path)
 *   runner.continue()         → runs the queued continuation
 *
 * The runner coordinates with AgentBridge through callback slots
 * so bridge remains the owner of session/config/events state.
 */

import { randomUUID } from "node:crypto";
import type { AgentSession } from "../../engine/agent/agent-session.ts";
import type { RuntimeEvent } from "../../engine/contracts/events.ts";
import type { RuntimeEventBus } from "../../events/runtime-event-bus.ts";
import type { RepositoryMap } from "../../features/repository-map/repository-map.ts";
import {
	formatSkillActivationNotice,
	SkillActivationSession,
} from "../../features/skills/activation.ts";
import {
	formatSkillInvocation,
	type Skill,
} from "../../features/skills/loader.ts";

// ── Callback slots — filled by AgentBridge at construction ────────────────

/**
 * Callbacks injected by AgentBridge to give the runner access to
 * bridge-owned state (session, config, event bus, etc.).
 */
export interface SessionRunnerCallbacks {
	/** Emit a RuntimeEvent through the bridge's event bus. */
	emit(event: RuntimeEvent): void;
	/** Report an error through the bridge's diagnostic bus. */
	reportError(
		error: unknown,
		context: { component: string; operation: string; recoverable: boolean },
	): void;
	/** Get the current AgentSession (null if not yet created). */
	getSession(): AgentSession | null;
	/** Get or create the AgentSession. */
	ensureSession(): AgentSession;
	/** Get the bridge-owned session id used for run correlation. */
	getSessionId(): string;
	/** Get the current AgentConfig system prompt. */
	getSystemPrompt(): string | undefined;
	/** Get trusted skills discovered by the runtime. */
	getSkills(): Skill[];
	/** Render repository-map context for the given message, if enabled. */
	renderRepositoryContext(message: string): string | undefined;
	/** Publish current context-token usage (bridge owns the measurement). */
	publishUsage(): void;
}

// ── SessionRunner ─────────────────────────────────────────────────────────

/**
 * Orchestrates one agent turn: prompt → continuation. Encapsulates
 * the full runMessage flow and the continuation
 * flow behind stable methods.
 *
 * All persistent state (session, config, events) lives in AgentBridge and is
 * accessed via the callback slots.
 */
export class SessionRunner {
	private readonly callbacks: SessionRunnerCallbacks;
	private readonly events: RuntimeEventBus;
	/** Live accessor — RepositoryMap is a runtime-context getter on the bridge. */
	private readonly getRepositoryMap: () => RepositoryMap | undefined;
	private readonly skillActivations = new SkillActivationSession();

	constructor(deps: {
		callbacks: SessionRunnerCallbacks;
		events: RuntimeEventBus;
		getRepositoryMap: () => RepositoryMap | undefined;
	}) {
		this.callbacks = deps.callbacks;
		this.events = deps.events;
		this.getRepositoryMap = deps.getRepositoryMap;
	}

	/**
	 * Submit a user message for a full agent turn.
	 *
	 * This is the core runMessage flow: repository-map context, skills
	 * advisory, session management, prompt, and continuation if queued.
	 * Startup hooks and MCP background loading are
	 * delegated to the bridge (which owns those concerns and runs them
	 * before calling submit).
	 */
	async submit(message: string, signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		const runId = `run_${randomUUID()}`;
		const turnId = `turn_${randomUUID()}`;
		this.events.beginRun({
			sessionId: this.callbacks.getSessionId(),
			runId,
			turnId,
		});

		let persistentSystemPrompt: string | undefined;
		let turnSystemPrompt = this.callbacks.getSystemPrompt();
		let turnSucceeded = false;
		const activations = isFormattedSkillInvocation(message)
			? []
			: this.skillActivations.select(this.callbacks.getSkills(), message);

		try {
			const session = this.callbacks.ensureSession();

			// Repository-map context for the initial message.
			const repositoryContext = this.callbacks.renderRepositoryContext(message);
			if (repositoryContext) {
				persistentSystemPrompt = this.callbacks.getSystemPrompt();
				turnSystemPrompt = `${persistentSystemPrompt}\n\n${repositoryContext}`;
				session.configure({ systemPrompt: turnSystemPrompt });
			}

			signal?.throwIfAborted();
			if (activations.length) {
				this.callbacks.emit({
					type: "notice",
					level: "info",
					label: "Skills",
					text: formatSkillActivationNotice(activations),
				});
			}

			this.callbacks.emit({ type: "turn_start", turnId });
			await session.prompt(message, {
				signal,
				contextContributions: activations.map(activation => ({
					source: `skill:${activation.skill.name}`,
					priority: activation.score,
					messages: [
						{
							role: "system",
							content: formatSkillInvocation(activation.skill),
						},
					],
				})),
			});
			turnSucceeded = true;
		} catch (err: unknown) {
			if (signal?.aborted) return;
			const error = err as Error;
			this.callbacks.reportError(error, {
				component: "agent-runtime",
				operation: "run-message",
				recoverable: false,
			});
			throw error;
		} finally {
			try {
				if (persistentSystemPrompt !== undefined) {
					this.callbacks
						.getSession()
						?.configure({ systemPrompt: persistentSystemPrompt });
				}
				this.callbacks.publishUsage();
				this.callbacks.emit({ type: "turn_end", turnId });

				const session = this.callbacks.getSession();
				const hasQueuedContinuation =
					turnSucceeded &&
					!signal?.aborted &&
					(session?.getQueues().nextTurn.length ?? 0) > 0;
				if (hasQueuedContinuation) {
					this.skillActivations.continueWith(activations);
					await this.continue(signal);
				} else {
					this.callbacks.emit({ type: "phase", state: "ready" });
				}
			} finally {
				if (this.callbacks.getSession()) {
					this.events.endRun();
				}
			}
		}
	}

	/**
	 * Run a queued continuation.
	 *
	 * Renders an empty repository query and runs the queued next-turn message.
	 * The continuation owns the terminal ready event (no READY is emitted
	 * between an interrupted turn and the queued replacement).
	 */
	async continue(signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		const session = this.callbacks.getSession();
		if (!session) return;

		const repoQuery = this.getRepositoryMap()?.render("");
		session.setRepositoryQuery(repoQuery);
		const activations = this.skillActivations.select(
			this.callbacks.getSkills(),
			"continue",
		);
		await session.runQueuedContinuation(undefined, repoQuery, {
			signal,
			contextContributions: activations.map(activation => ({
				source: `skill:${activation.skill.name}`,
				priority: activation.score,
				messages: [
					{
						role: "system",
						content: formatSkillInvocation(activation.skill),
					},
				],
			})),
		});
	}
}

function isFormattedSkillInvocation(message: string): boolean {
	return /^\s*<skill\s+name="[^"]+"/u.test(message);
}
