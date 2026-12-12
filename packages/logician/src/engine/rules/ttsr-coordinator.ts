// ── TTSR Coordinator ───────────────────────────────────────────────────────
// Bridges the TTSR manager with the provider streaming layer.
//
// On each stream delta the coordinator feeds the TTSR manager. When a rule
// matches it aborts the in-flight provider call via an AbortController,
// records the injection content, and returns the abort result so the caller
// can truncate history and retry.
//
// Usage:
//   const coordinator = new TtsrCoordinator(manager, emit);
//   // Pass coordinator callbacks into buildStreamingCallbacks:
//   const callbacks = buildStreamingCallbacks(turnId, queue, {
//     onDelta: coordinator.onDelta.bind(coordinator),
//     onThinking: coordinator.onThinking.bind(coordinator),
//     onToolCallDelta: coordinator.onToolCallDelta.bind(coordinator),
//     onToolCallStart: coordinator.onToolCallStart.bind(coordinator),
//   });
//   // Pass coordinator's abort signal into backend.generate options.
//   // Catch AbortTtsrMatch to inject rules and retry.

import type { AgentEventSink } from "../contracts/messages.ts";
import type { TtsrMatchContext, TtsrRule } from "../contracts/rules.ts";
import type { TtsrManager } from "./ttsr-manager.ts";

// ── Abort signal thrown on rule match ───────────────────────────────────────

/**
 * Error thrown when a TTSR rule matches mid-stream.
 * The caller catches this, injects the rule content, and retries.
 */
export class AbortTtsrMatch extends Error {
	readonly rules: TtsrRule[];
	readonly injectionContent: string;
	readonly source: TtsrMatchContext["source"];
	readonly toolName: string | undefined;

	constructor(
		rules: TtsrRule[],
		injectionContent: string,
		source: TtsrMatchContext["source"],
		toolName: string | undefined,
	) {
		const ruleNames = rules.map(r => r.name).join(", ");
		super(`TTSR matched rules: ${ruleNames}`);
		this.name = "AbortTtsrMatch";
		this.rules = rules;
		this.injectionContent = injectionContent;
		this.source = source;
		this.toolName = toolName;
	}
}

// ── Coordinator ─────────────────────────────────────────────────────────────

export interface TtsrCoordinatorCallbacks {
	onDelta?(delta: string): void;
	onThinking?(delta: string): void;
	onToolCallStart?(toolCallId: string, name: string, args: string): void;
	onToolCallDelta?(toolCallId: string, delta: string): void;
}

export class TtsrCoordinator {
	readonly #manager: TtsrManager | undefined;
	readonly #abortController = new AbortController();
	readonly #emit: AgentEventSink;
	/** Injection content accumulated since the last abort. */
	#pendingInjections: TtsrRule[] = [];
	/** Whether an abort has been triggered (stream is being cancelled). */
	#abortPending = false;
	/** Tool-call ID of the currently streaming tool (for scoped aborts). */
	#activeToolCallId: string | undefined;
	/** Tool name of the currently streaming tool. */
	#activeToolName: string | undefined;

	constructor(manager: TtsrManager | undefined, emit: AgentEventSink) {
		this.#manager = manager;
		this.#emit = emit;
	}

	/** Abort signal to pass to backend.generate(). */
	get signal(): AbortSignal {
		return this.#abortController.signal;
	}

	/** Whether a TTSR abort is currently pending. */
	get isAborting(): boolean {
		return this.#abortPending;
	}

	/** Get the current TTSR settings. */
	getSettings(): import("../contracts/rules.ts").TtsrSettings {
		return (
			this.#manager?.getSettings() ?? {
				enabled: true,
				contextMode: "discard" as const,
				interruptMode: "always" as const,
				repeatMode: "once" as const,
				repeatGap: 10,
				builtinRules: true,
				disabledRules: [],
				judge: true,
			}
		);
	}

	/** Reset buffers at the start of a new turn or assistant message. */
	reset(): void {
		this.#manager?.resetBuffer();
		this.#abortPending = false;
		this.#pendingInjections = [];
		this.#activeToolCallId = undefined;
		// Only reset the abort controller if we're not already aborting;
		// a mid-stream abort needs to keep the signal alive until the
		// retry loop catches the error.
	}

	/** Check a text delta and abort if a rule matches. */
	onDelta(delta: string): void {
		if (this.#abortPending) return;
		if (!this.#manager?.hasRules()) return;

		const ctx: TtsrMatchContext = { source: "text" };
		const rules = this.#manager.checkDelta(delta, ctx);
		if (rules.length > 0) {
			this.#triggerAbort(rules, ctx);
		}
	}

	/** Check a thinking (reasoning) delta and abort if a rule matches. */
	onThinking(delta: string): void {
		if (this.#abortPending) return;
		if (!this.#manager?.hasRules()) return;

		const ctx: TtsrMatchContext = { source: "thinking" };
		const rules = this.#manager.checkDelta(delta, ctx);
		if (rules.length > 0) {
			this.#triggerAbort(rules, ctx);
		}
	}

	/**
	 * Check a tool-call argument delta and abort if a rule matches.
	 * @param toolCallId — the tool call ID (for scoped aborts).
	 * @param delta — the argument delta.
	 * @param filePaths — files the tool operates on (for path-scoped rules).
	 */
	onToolCallDelta(
		toolCallId: string,
		delta: string,
		filePaths?: string[],
	): void {
		if (this.#abortPending) return;
		if (!this.#manager?.hasRules()) return;

		this.#activeToolCallId = toolCallId;
		const ctx: TtsrMatchContext = {
			source: "tool",
			toolName: this.#activeToolName,
			filePaths,
			streamKey: toolCallId,
		};
		const rules = this.#manager.checkDelta(delta, ctx);
		if (rules.length > 0) {
			this.#triggerAbort(rules, ctx);
		}
	}

	/** Track the tool-call start (for scoped aborts). */
	onToolCallStart(toolCallId: string, toolName: string, _args: string): void {
		this.#activeToolCallId = toolCallId;
		this.#activeToolName = toolName;
	}

	/**
	 * Finalize a tool call — check the accumulated arguments against
	 * AST conditions. Returns true if an AST rule matched and triggered
	 * an abort.
	 */
	async onToolCallEnd(
		toolCallId: string,
		filePaths?: string[],
	): Promise<boolean> {
		if (!this.#manager?.hasRules()) return false;

		const ctx: TtsrMatchContext = {
			source: "tool",
			toolName: undefined,
			filePaths,
			streamKey: toolCallId,
		};

		// Check AST conditions against the final accumulated snapshot.
		// The manager's buffer for this streamKey already contains the
		// full accumulated arguments from onToolCallDelta calls.
		const rules = this.#manager.checkSnapshot("", ctx);
		if (rules.length > 0) {
			this.#triggerAbort(rules, ctx);
			return true;
		}
		return false;
	}

	/**
	 * Check a pre-built snapshot (e.g. from a tool's matcherDigest) against
	 * TTSR rules. Used for tools that expose their argument digest directly.
	 */
	async checkSnapshot(
		snapshot: string,
		filePaths?: string[],
	): Promise<TtsrRule[]> {
		if (!this.#manager?.hasRules()) return [];
		if (this.#abortPending) return [];

		const ctx: TtsrMatchContext = {
			source: "tool",
			toolName: undefined,
			filePaths,
			streamKey: this.#activeToolCallId,
		};
		const rules = this.#manager.checkSnapshot(snapshot, ctx);
		if (rules.length > 0) {
			this.#triggerAbort(rules, ctx);
		}
		return rules;
	}

	/**
	 * Check AST conditions against a snapshot. Used for pre-execution
	 * tool validation (before the tool runs).
	 */
	async checkAstSnapshot(
		snapshot: string,
		filePaths?: string[],
	): Promise<TtsrRule[]> {
		if (!this.#manager?.hasRules()) return [];
		if (this.#abortPending) return [];

		const ctx: TtsrMatchContext = {
			source: "tool",
			toolName: undefined,
			filePaths,
			streamKey: this.#activeToolCallId,
		};
		const rules = await this.#manager.checkAstSnapshot(snapshot, ctx);
		if (rules.length > 0) {
			this.#triggerAbort(rules, ctx);
		}
		return rules;
	}

	/**
	 * Get accumulated injection content and clear the pending buffer.
	 * Call this after catching AbortTtsrMatch to get the rules to inject.
	 */
	getInjectionContent(): { content: string; rules: TtsrRule[] } | undefined {
		if (this.#pendingInjections.length === 0) return undefined;
		const rules = this.#pendingInjections;
		const content = rules
			.map(rule => `[TTSR rule: ${rule.name}] ${rule.content}`)
			.join("\n\n");
		this.#pendingInjections = [];
		return { content, rules };
	}

	/** Mark rules as injected (for repeat gating). */
	markInjected(rules: TtsrRule[]): void {
		this.#manager?.markInjected(rules);
	}

	/** Release the abort and prepare for the next turn. */
	release(): void {
		this.#abortPending = false;
		this.#pendingInjections = [];
		this.#activeToolCallId = undefined;
	}

	// ── Private ────────────────────────────────────────────────────────────

	#triggerAbort(rules: TtsrRule[], ctx: TtsrMatchContext): void {
		if (this.#abortPending) return;
		this.#abortPending = true;

		// Accumulate rules (dedup by name).
		const seen = new Set(this.#pendingInjections.map(r => r.name));
		for (const rule of rules) {
			if (!seen.has(rule.name)) {
				this.#pendingInjections.push(rule);
				seen.add(rule.name);
			}
		}

		// Emit a ttsr_triggered event for the TUI.
		this.#emit({
			type: "guard_triggered",
			guard: "loop_detected",
			message: `TTSR matched: ${rules.map(r => r.name).join(", ")}`,
			iteration: 0, // will be overwritten by the loop
			toolName: ctx.source === "tool" ? ctx.toolName : undefined,
		});

		// Abort the in-flight provider call.
		this.#abortController.abort(
			new AbortTtsrMatch(
				rules,
				this.#pendingInjections
					.map(r => `[TTSR rule: ${r.name}] ${r.content}`)
					.join("\n\n"),
				ctx.source,
				ctx.toolName,
			),
		);
	}
}
