import { expect, test } from "bun:test";
import { ToolResultCache } from "../../tools/tool-result-cache.ts";

test("cache replacement retains capacity and recency without spurious evictions", () => {
	const cache = new ToolResultCache(2);
	cache.put("a", "{}", "first", false);
	cache.put("b", "{}", "other", false);
	cache.put("a", "{}", "replacement", false);
	expect(cache.size).toBe(2);
	expect(cache.stats().evictions).toBe(0);
	expect(cache.get("b", "{}")?.result).toBe("other");
	cache.put("c", "{}", "new", false);
	expect(cache.get("a", "{}")).toBeNull();
	expect(cache.get("b", "{}")?.result).toBe("other");
	expect(cache.stats().evictions).toBe(1);
});

test("cache keys retain prototype-named JSON fields and canonicalize object order", () => {
	const cache = new ToolResultCache();
	cache.put("tool", '{"__proto__":{"value":1},"z":2}', "one", false);
	expect(cache.get("tool", '{"z":2,"__proto__":{"value":1}}')?.result).toBe(
		"one",
	);
	expect(cache.get("tool", '{"__proto__":{"value":2},"z":2}')).toBeNull();
	expect(cache.get("tool", '{"z":2}')).toBeNull();
});

test("cache rejects unbounded configurations and zero TTL expires immediately", () => {
	for (const size of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
		expect(() => new ToolResultCache(size)).toThrow(RangeError);
	for (const ttl of [-1, Number.NaN, Number.POSITIVE_INFINITY])
		expect(() => new ToolResultCache(2, ttl)).toThrow(RangeError);
	const cache = new ToolResultCache(2, 0);
	cache.put("tool", "{}", "expired", false);
	expect(cache.get("tool", "{}")).toBeNull();
});

test("uncloneable result metadata skips caching without changing execution", () => {
	const cache = new ToolResultCache();
	cache.putResult("tool", "{}", {
		content: "ok",
		details: { callback: () => "live" },
	});
	expect(cache.size).toBe(0);
	expect(cache.get("tool", "{}")).toBeNull();
});

test("byte pressure evicts least-recent payloads before the entry limit", () => {
	const probe = new ToolResultCache();
	const text = "value".repeat(40);
	probe.put("a", "{}", text, false);
	const entryBytes = probe.stats().bytes;
	const cache = new ToolResultCache(10, 60_000, entryBytes * 2 + 8);
	cache.put("a", "{}", text, false);
	cache.put("b", "{}", text, false);
	expect(cache.get("a", "{}")?.result).toBe(text);
	cache.put("c", "{}", text, false);
	expect(cache.size).toBe(2);
	expect(cache.get("b", "{}")).toBeNull();
	expect(cache.get("a", "{}")?.result).toBe(text);
	expect(cache.get("c", "{}")?.result).toBe(text);
	expect(cache.stats().bytes).toBeLessThanOrEqual(cache.stats().maxBytes);
	expect(cache.stats().evictions).toBe(1);
	cache.put("a", "{}", "short", false);
	expect(cache.stats().bytes).toBeLessThan(entryBytes * 2);
	cache.clear();
	expect(cache.stats().bytes).toBe(0);
});

test("oversized binary and Map metadata bypass caching and invalidate old replacements", () => {
	const cache = new ToolResultCache(10, 60_000, 512);
	cache.put("a", "{}", "old", false);
	cache.putResult("a", "{}", {
		content: "new",
		details: { buffer: new Uint8Array(2048) },
	});
	expect(cache.get("a", "{}")).toBeNull();
	cache.putResult("b", "{}", {
		content: "ok",
		details: { map: new Map([["key", "x".repeat(2048)]]) },
	});
	expect(cache.size).toBe(0);
	expect(cache.stats().bytes).toBe(0);
});

test("expiry and stale file sentinels release byte accounting", () => {
	const expired = new ToolResultCache(2, 0);
	expired.put("a", "{}", "value", false);
	expect(expired.stats().bytes).toBeGreaterThan(0);
	expect(expired.get("a", "{}")).toBeNull();
	expect(expired.stats().bytes).toBe(0);
	const stale = new ToolResultCache();
	stale.put("a", "{}", "value", false, "old");
	expect(stale.get("a", "{}", "new")).toBeNull();
	expect(stale.stats().bytes).toBe(0);
	for (const bytes of [0, -1, 1.5, Number.NaN, Infinity])
		expect(() => new ToolResultCache(2, 60_000, bytes)).toThrow(RangeError);
});

test("tool invalidation removes only that tool and releases retained bytes", () => {
	const cache = new ToolResultCache();
	cache.put("device", '{"key":1}', "first", false);
	cache.put("device", '{"key":2}', "second", false);
	cache.put("device::other", "{}", "keep", false);
	const bytes = cache.stats().bytes;
	cache.invalidateTool("device");
	expect(cache.size).toBe(1);
	expect(cache.get("device", '{"key":1}')).toBeNull();
	expect(cache.get("device", '{"key":2}')).toBeNull();
	expect(cache.get("device::other", "{}")?.result).toBe("keep");
	expect(cache.stats().bytes).toBeLessThan(bytes);
	expect(cache.stats().evictions).toBe(0);
	cache.invalidateTool("device::other");
	expect(cache.stats().bytes).toBe(0);
});
