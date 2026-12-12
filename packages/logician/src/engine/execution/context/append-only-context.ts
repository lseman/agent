/**
 * Append-only context manager — the core of stable-prefix optimization.
 *
 * Manages a stable prefix (system prompt + tools) and an append-only
 * message log. Together, they keep provider request payloads byte-identical
 * for unchanged turns, maximizing KV-cache hit rates on providers that
 * support prompt caching.
 *
 * Usage:
 * ```
 * const mgr = new AppendOnlyContextManager();
 *
 * // First turn: build the prefix and start the log
 * const ctx = mgr.build(systemPrompt, toolDefs);
 * mgr.syncMessages(llmMessages); // grow the log
 *
 * // Subsequent turns: prefix is cached, messages only grow
 * ctx = mgr.build(systemPrompt, toolDefs); // returns cached prefix
 * mgr.syncMessages(llmMessages);
 *
 * // Compaction: replace tail with summary
 * mgr.replaceTail(compactedMessage);
 * ```
 *
 * This module replaces `PrefixStabilityTracker` (which only detected
 * divergence) with a full append-only system that *preserves* the stable
 * prefix so the provider's KV cache stays warm.
 */

import type { AgentMessage, Message } from "../../contracts/messages.ts";
import { AppendOnlyLog } from "./append-only-log.ts";
import { StablePrefix } from "./stable-prefix.ts";

// ── Message version tracking ─────────────────────────────────────────────────

/**
 * Estimate the "version" of a message for digest memoization.
 * Messages that are the same object but mutated in-place (compaction,
 * transformContext re-render, image strip) must have their digest
 * recomputed. This function returns a version tag that callers must
 * invalidate when they mutate synced messages.
 */
function messageVersion(msg: AgentMessage): number {
	const candidate = msg as unknown as Record<string, unknown>;
	return (
		typeof candidate.estimateVersion === "number"
			? candidate.estimateVersion
			: 1
	) as number;
}

// ── AppendOnlyContextManager ─────────────────────────────────────────────────

/**
 * Manages a stable prefix + append-only log for the agent loop.
 *
 * Call `build()` each turn to get a Context with stable
 * `systemPrompt` and `toolDefinitions`, then `syncMessages()` after
 * `convertToLlm` each turn to keep the log in sync.
 */
export class AppendOnlyContextManager {
	readonly prefix = new StablePrefix();
	readonly log = new AppendOnlyLog();
	#lastSyncCount = 0;
	/**
	 * Per-message digests of the synced log. Enables in-place rewrite
	 * detection: a compaction, pruning pass, or steering re-wrap can
	 * change a single message's bytes while keeping its object identity.
	 * The digest detects this so we can preserve the byte-stable prefix
	 * instead of re-sending the entire conversation.
	 */
	#messageDigests: number[] = [];
	/** Digest memo by message object identity + version. */
	#digestMemo = new WeakMap<object, { version: number; digest: number }>();

	/**
	 * Build the context for this turn. The prefix is cached on the fast
	 * path (same serialized system prompt and full tool definitions → cached
	 * object references returned).
	 *
	 * The returned messages come from the append-only log: they only grow
	 * (via syncMessages) or get truncated on compaction.
	 */
	build(
		systemPrompt: string,
		toolDefinitions: readonly Record<string, unknown>[],
	): {
		systemPrompt: string;
		toolDefinitions: readonly Record<string, unknown>[];
		messages: Message[];
		changed: boolean;
	} {
		const changed = this.prefix.build(systemPrompt, toolDefinitions);
		const prefix = this.prefix.get();
		return {
			systemPrompt: prefix.systemPrompt,
			toolDefinitions: prefix.toolDefinitions,
			messages: this.log.toMessages(),
			changed,
		};
	}

	/**
	 * Sync normalized (provider-level) messages into the append-only log.
	 *
	 * Three cases:
	 *
	 * 1. **Append**: same prefix, new tail → push the new entries.
	 * 2. **Compaction**: shorter array → clear the log and replay.
	 * 3. **In-place rewrite**: find the longest byte-stable prefix, drop
	 *    the log down to that prefix, then append the diverged tail.
	 */
	syncMessages(normalizedMessages: readonly AgentMessage[]): void {
		const count = normalizedMessages.length;

		// Case 2: Compaction (array shrunk) — every previously-synced
		// message is gone, so the log can't carry any byte-stable bytes.
		if (count < this.#lastSyncCount) {
			this.log.clear();
			this.#lastSyncCount = 0;
			this.#messageDigests = [];
		}

		// Case 3: In-place rewrite — trim the log down to the longest
		// byte-stable prefix that both the previous sync and the new
		// messages share. Anything past that point will be re-appended
		// with the new bytes.
		if (this.#lastSyncCount > 0) {
			const stableCount = this.#longestStablePrefix(normalizedMessages);
			if (stableCount < this.#lastSyncCount) {
				this.log.truncate(stableCount);
				this.#lastSyncCount = stableCount;
				this.#messageDigests.length = stableCount;
			}
		}

		// Append the diverged tail (or the full delta on a normal turn).
		for (let i = this.#lastSyncCount; i < count; i++) {
			const msg = normalizedMessages[i];
			if (msg) {
				this.log.append(msg as Message);
				this.#messageDigests.push(this.#computeDigest(msg));
			}
		}
		this.#lastSyncCount = count;
	}

	/**
	 * Reset prefix + log for a model/provider switch while mode stays active.
	 */
	invalidateForModelChange(): void {
		this.prefix.invalidate();
		this.log.clear();
		this.#lastSyncCount = 0;
		this.#messageDigests = [];
	}

	/** Reset the sync cursor AND clear the log. */
	resetSyncCursor(): void {
		this.log.clear();
		this.#lastSyncCount = 0;
		this.#messageDigests = [];
	}

	/**
	 * Replace the last message in the log — used by compaction to
	 * insert a summary message at the compaction boundary.
	 */
	replaceTail(message: AgentMessage): void {
		this.log.replaceTail(message as Message);
	}

	/** Append a message directly (for initial session restore). */
	appendMessage(message: Message): void {
		this.log.append(message);
		this.#messageDigests.push(this.#computeDigest(message as AgentMessage));
	}

	/** Full reset: clear prefix, log, and sync state. */
	reset(): void {
		this.prefix.invalidate();
		this.log.clear();
		this.#lastSyncCount = 0;
		this.#messageDigests = [];
	}

	/**
	 * Initialize from an existing message list (e.g. session restore).
	 * All messages are synced as stable entries.
	 */
	initWithMessages(messages: readonly AgentMessage[]): void {
		for (const msg of messages) {
			if (msg) {
				this.log.append(msg as Message);
				this.#messageDigests.push(this.#computeDigest(msg));
			}
		}
		this.#lastSyncCount = messages.length;
	}

	/**
	 * Bump the estimate version used for digest memoization.
	 * Call this when messages are mutated in-place (compaction, pruning,
	 * transformContext re-render, image strip) so the digest memo
	 * recomputes on the next sync.
	 */
	invalidateMessageCache(): void {
		// Bump the version by incrementing the version counter in each message.
		for (const msg of this.log.entries()) {
			const m = msg as unknown as Record<string, unknown>;
			m.estimateVersion = ((m.estimateVersion as number) ?? 1) + 1;
		}
		// Invalidate the memo so digests recompute.
		this.#digestMemo = new WeakMap();
	}

	/** Index of the first message whose serialized bytes differ from the previously-synced log. */
	#longestStablePrefix(messages: readonly AgentMessage[]): number {
		const bound = Math.min(this.#lastSyncCount, messages.length);
		for (let i = 0; i < bound; i++) {
			const message = messages[i];
			if (
				!message ||
				this.#computeDigest(message) !== this.#messageDigests[i]
			) {
				return i;
			}
		}
		return bound;
	}

	/**
	 * Deterministic digest over every field the provider may serialize.
	 * Memoized by message object identity + version to avoid recomputing
	 * on steady-state turns where the same objects arrive every time.
	 */
	#computeDigest(msg: AgentMessage): number {
		const m = msg as unknown as Record<string, unknown>;
		const version = messageVersion(msg);
		const cached = this.#digestMemo.get(m);
		if (cached !== undefined && cached.version === version)
			return cached.digest;

		const payload = JSON.stringify({
			r: m.role ?? null,
			c: m.content ?? null,
			pp: m.providerPayload ?? null,
			tc: m.toolCalls ?? m.tool_calls ?? null,
			tcid: m.toolCallId ?? m.tool_call_id ?? null,
			tn: m.toolName ?? m.name ?? null,
			err: m.isError ?? null,
			id: m.id ?? null,
		});
		let hash = 0x811c9dc5;
		for (let i = 0; i < payload.length; i++) {
			hash ^= payload.charCodeAt(i);
			hash = Math.imul(hash, 0x01000193);
		}
		const hash32 = hash >>> 0;
		this.#digestMemo.set(m, { version, digest: hash32 });
		return hash32;
	}
}
