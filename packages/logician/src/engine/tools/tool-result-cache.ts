import { serialize } from "node:v8";
import type { ToolResult } from "../contracts/messages.ts";

// ── Tool Result Cache ──────────────────────────────────────────────────────
// LRU cache for tool execution results. Skips re-executing identical tool calls
// (same name + same parsed arguments). Only caches successful results.
//
// Caching is opt-in per tool (Tool.cacheable) — the registry never consults
// this cache for tools with side effects or time-varying output.
//
// Entries can carry an mtime sentinel; the registry passes the current
// sentinel on lookup and a mismatch (file changed on disk) invalidates the
// entry.

type Sortable = unknown;

function sortKeys(value: Sortable): Sortable {
	if (Array.isArray(value)) return value.map(sortKeys);
	if (value && typeof value === "object") {
		const sorted = Object.keys(value as Record<string, unknown>).sort();
		const result = Object.create(null) as Record<string, unknown>;
		for (const key of sorted) {
			result[key] = sortKeys((value as Record<string, unknown>)[key]);
		}
		return result;
	}
	return value;
}

function canonicalizeArgs(args: string): string {
	try {
		const parsed = JSON.parse(args);
		return JSON.stringify(sortKeys(parsed));
	} catch (_e: unknown) {
		// Non-JSON args: use raw string (rare, but safe fallback)
		return args;
	}
}

export interface CacheEntry {
	result: string;
	isError: boolean;
	/** Preserve whether the original result supplied an explicit outcome. */
	explicitIsError?: boolean | undefined;
	details?: Record<string, unknown> | undefined;
	terminate?: boolean | undefined;
	/** Epoch ms when this entry expires. undefined = no expiry. */
	expiresAt?: number | undefined;
	/** Mtime sentinel for file-based invalidation. undefined = no mtime key. */
	mtimeKey?: string | undefined;
}

export interface CacheStats {
	hits: number;
	misses: number;
	evictions: number;
	hitRate: number;
	/** Encoded retained payload bytes, not JavaScript heap size. */
	bytes: number;
	maxBytes: number;
}

export class ToolResultCache {
	private cache = new Map<
		string,
		{ toolName: string; entry: CacheEntry; bytes: number }
	>();
	private payloadBytes = 0;
	private readonly maxBytes: number;
	private maxSize: number;
	private defaultTtlMs: number;
	private hits = 0;
	private misses = 0;
	private evictions = 0;

	constructor(
		maxSize = 2000,
		defaultTtlMs = 60_000,
		maxBytes = 16 * 1024 * 1024,
	) {
		if (!Number.isSafeInteger(maxSize) || maxSize < 1)
			throw new RangeError("Cache size must be a positive safe integer");
		if (!Number.isFinite(defaultTtlMs) || defaultTtlMs < 0)
			throw new RangeError("Cache TTL must be finite and non-negative");
		if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
			throw new RangeError("Cache byte budget must be a positive safe integer");
		this.maxBytes = maxBytes;
		this.maxSize = maxSize;
		this.defaultTtlMs = defaultTtlMs;
	}

	/**
	 * Look up a cached result. Returns null if not found, expired, error, or
	 * stale (stored mtime sentinel differs from `currentMtimeKey`).
	 */
	get(
		toolName: string,
		args: string,
		currentMtimeKey?: string,
	): CacheEntry | null {
		const key = `${toolName}::${canonicalizeArgs(args)}`;
		const stored = this.cache.get(key);
		if (stored) {
			const entry = stored.entry;
			// Never serve cached errors — re-execute to detect transient failures
			if (entry.isError) {
				this.remove(key);
				this.misses++;
				return null;
			}
			// TTL check
			if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt) {
				this.remove(key);
				this.misses++;
				return null;
			}
			// Mtime check: the underlying file changed since the entry was stored
			if (entry.mtimeKey && entry.mtimeKey !== currentMtimeKey) {
				this.remove(key);
				this.misses++;
				return null;
			}
			this.hits++;
			this.cache.delete(key);
			this.cache.set(key, stored);
			return {
				...entry,
				...(entry.details ? { details: structuredClone(entry.details) } : {}),
			};
		}

		this.misses++;
		return null;
	}

	/** Store a tool result. Skips error results. */
	put(
		toolName: string,
		args: string,
		result: string,
		isError: boolean,
		mtimeKey?: string,
		explicitIsError?: boolean,
	): void {
		if (isError) return;
		this.putResult(
			toolName,
			args,
			{ content: result, isError: explicitIsError },
			mtimeKey,
		);
	}

	/** Cache the reusable result, excluding per-call identity and mutable aliases. */
	putResult(
		toolName: string,
		args: string,
		result: ToolResult,
		mtimeKey?: string,
	): void {
		if (result.isError) return;
		const key = `${toolName}::${canonicalizeArgs(args)}`;
		// A newer observation must not leave a stale replacement behind if it cannot fit.
		this.remove(key);
		let entry: CacheEntry;
		let bytes: number;
		try {
			entry = {
				result: result.content,
				isError: false,
				explicitIsError: result.isError,
				details: result.details ? structuredClone(result.details) : undefined,
				terminate: result.terminate,
				expiresAt: Date.now() + this.defaultTtlMs,
				mtimeKey,
			};
			bytes = serialize({ key, entry }).byteLength;
		} catch {
			return;
		} // Metadata unsuitable for copying/encoding bypasses caching.
		if (bytes > this.maxBytes) return;
		while (
			this.cache.size >= this.maxSize ||
			this.payloadBytes + bytes > this.maxBytes
		) {
			const firstKey = this.cache.keys().next().value;
			if (firstKey === undefined) break;
			this.remove(firstKey);
			this.evictions++;
		}
		this.cache.set(key, { toolName, entry, bytes });
		this.payloadBytes += bytes;
	}

	private remove(key: string): void {
		const stored = this.cache.get(key);
		if (!stored) return;
		this.payloadBytes -= stored.bytes;
		this.cache.delete(key);
	}

	/** Retire all observations from a removed or replaced tool. */
	invalidateTool(toolName: string): void {
		for (const [key, stored] of this.cache)
			if (stored.toolName === toolName) this.remove(key);
	}

	/** Clear the entire cache. */
	clear(): void {
		this.cache.clear();
		this.payloadBytes = 0;
	}

	/** Current cache size. */
	get size(): number {
		return this.cache.size;
	}

	/** Get cache performance statistics. */
	stats(): CacheStats {
		const total = this.hits + this.misses;
		return {
			bytes: this.payloadBytes,
			maxBytes: this.maxBytes,
			hits: this.hits,
			misses: this.misses,
			evictions: this.evictions,
			hitRate: total > 0 ? (this.hits / total) * 100 : 0,
		};
	}

	/** Reset statistics counters. */
	resetStats(): void {
		this.hits = 0;
		this.misses = 0;
		this.evictions = 0;
	}
}
