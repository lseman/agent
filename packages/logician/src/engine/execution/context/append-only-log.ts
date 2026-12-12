/**
 * Append-only message log — preserves object identity across turns so
 * provider prefix caches (llama.cpp, Anthropic, etc.) hit at the maximum
 * possible rate.
 *
 * The only mutation path is `replaceTail()` (compaction) and `truncate()`.
 * Every other operation is append-only.
 *
 * Combined with {@link StablePrefix} in an {@link AppendOnlyContextManager},
 * the system prompt + tool specs are frozen into a stable prefix while
 * messages only grow — each turn, only the new user message delta is a
 * cache miss.
 */

import type { Message } from "../../contracts/messages.ts";

// ── AppendOnlyLog ────────────────────────────────────────────────────────────

/**
 * Append-only message log at the Message[] (provider-level) layer.
 *
 * The only mutation path is `replaceTail()`, reserved for compaction.
 * Every other operation is append-only.
 */
export class AppendOnlyLog {
	#entries: Message[] = [];

	get length(): number {
		return this.#entries.length;
	}

	get isReadonly(): boolean {
		return this.#entries.length === 0;
	}

	append(message: Message): void {
		this.#entries.push(message);
	}

	extend(messages: Message[]): void {
		for (const m of messages) this.#entries.push(m);
	}

	/** Replace the last entry — only legal for compaction. */
	replaceTail(replacement: Message): void {
		const idx = this.#entries.length - 1;
		if (idx >= 0) this.#entries[idx] = replacement;
	}

	/** Returns a shallow copy of all entries. */
	toMessages(): Message[] {
		return this.#entries.slice();
	}

	/** Direct readonly access for in-place inspection. */
	entries(): readonly Message[] {
		return this.#entries;
	}

	/**
	 * Drop entries past index `count`, keeping the first `count` byte-stable.
	 * Used by AppendOnlyContextManager.syncMessages to preserve the
	 * already-on-the-wire prefix when a later message diverges.
	 */
	truncate(count: number): void {
		if (count < 0) count = 0;
		if (count >= this.#entries.length) return;
		this.#entries.length = count;
	}

	clear(): void {
		this.#entries = [];
	}

	/**
	 * Replace the log entries — used after compaction when the entire
	 * message history has been rewritten.
	 */
	replace(entries: Message[]): void {
		this.#entries = entries;
	}
}
