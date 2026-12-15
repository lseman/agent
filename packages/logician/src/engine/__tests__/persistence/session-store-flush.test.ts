import { test, vi } from "bun:test";
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type SessionDurabilityDiagnostic,
	SessionStore,
} from "../../persistence/session-store.ts";

const msg = (content: string) => ({
	role: "user" as const,
	content,
	timestamp: Date.now(),
});

const NEAR_NEVER_MS = 60_000;

test("failed scheduled metadata flush reports degradation and retries on recovery", () => {
	const dir = mkdtempSync(join(tmpdir(), "logician-flush-failure-"));
	const diagnostics: SessionDurabilityDiagnostic[] = [];
	const published: unknown[] = [];
	const topic = channel("logician.session.durability");
	const subscriber = (event: unknown) => published.push(event);
	topic.subscribe(subscriber);
	const store = new SessionStore("failure", {
		baseDir: dir,
		flushDelayMs: 10,
		onDurabilityChange: diagnostic => {
			diagnostics.push(diagnostic);
			throw new Error("observer failure");
		},
	});
	vi.useFakeTimers();
	try {
		store.append(msg("survives failure"));
		const metaPath = join(store.dirPath, "meta.json");
		rmSync(metaPath);
		mkdirSync(metaPath);
		vi.advanceTimersByTime(20);
		assert.deepEqual(
			diagnostics.map(d => d.status),
			["degraded"],
		);
		assert.equal(diagnostics[0]?.sessionId, "failure");
		assert.ok(diagnostics[0]?.error instanceof Error);
		assert.throws(() => store.flush());
		assert.equal(diagnostics.length, 1);
		rmSync(metaPath, { recursive: true });
		store.flush();
		assert.deepEqual(
			diagnostics.map(d => d.status),
			["degraded", "recovered"],
		);
		assert.equal(store.getMeta().messageCount, 1);
		store.flush();
		assert.equal(diagnostics.length, 2);
		assert.deepEqual(published, diagnostics);
	} finally {
		topic.unsubscribe(subscriber);
		vi.useRealTimers();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("journal writes are immediate; metadata coalesces until flush", () => {
	const dir = mkdtempSync(join(tmpdir(), "logician-flush-"));
	const store = new SessionStore("flush-meta", {
		baseDir: dir,
		flushDelayMs: NEAR_NEVER_MS,
	});
	store.append(msg("one"));
	store.append(msg("two"));
	// Metadata is coalesced: the projection is stale until a flush.
	assert.equal(store.getMeta().messageCount, 0);
	// The journal write is synchronous, so a fresh instance sees the data
	// without waiting for the coalesced flush.
	const reloaded = new SessionStore("flush-meta", { baseDir: dir });
	assert.deepEqual(
		reloaded.load().map(m => m.content),
		["one", "two"],
	);
	store.flush();
	assert.equal(store.getMeta().messageCount, 2);
});

test("large appends flush immediately via the pending-bytes threshold", () => {
	const dir = mkdtempSync(join(tmpdir(), "logician-flush-"));
	const store = new SessionStore("flush-bytes", {
		baseDir: dir,
		flushDelayMs: NEAR_NEVER_MS,
		maxPendingBytes: 100,
	});
	store.append({
		role: "user",
		content: "x".repeat(200),
		timestamp: Date.now(),
	});
	assert.equal(store.getMeta().messageCount, 1);
});

test("coalesced flush fires after the delay window", () => {
	const dir = mkdtempSync(join(tmpdir(), "logician-flush-"));
	vi.useFakeTimers();
	try {
		const store = new SessionStore("flush-timer", {
			baseDir: dir,
			flushDelayMs: 20,
		});
		store.append(msg("timer"));
		vi.advanceTimersByTime(30);
		assert.equal(store.getMeta().messageCount, 1);
	} finally {
		vi.useRealTimers();
	}
});

test("clear cancels the pending flush without resurrecting the directory", () => {
	const dir = mkdtempSync(join(tmpdir(), "logician-flush-"));
	vi.useFakeTimers();
	try {
		const store = new SessionStore("flush-clear", {
			baseDir: dir,
			flushDelayMs: 10,
		});
		store.append(msg("doomed"));
		store.clear();
		// If the timer were still armed, the flush would recreate the
		// directory with a stale metadata file.
		vi.advanceTimersByTime(100);
		assert.equal(existsSync(store.dirPath), false);
		store.flush();
		assert.equal(existsSync(store.dirPath), false);
	} finally {
		vi.useRealTimers();
	}
});

test("truncate settles coalesced state before rewriting", () => {
	const dir = mkdtempSync(join(tmpdir(), "logician-flush-"));
	const store = new SessionStore("flush-trunc", {
		baseDir: dir,
		flushDelayMs: NEAR_NEVER_MS,
	});
	for (let i = 0; i < 5; i++) store.append(msg(`m${i}`));
	store.truncate(2);
	assert.deepEqual(
		store.load().map(m => m.content),
		["m3", "m4"],
	);
	assert.equal(store.getMeta().messageCount, 2);
});

test("truncate zero clears durable history and permits a new root", () => {
	const dir = mkdtempSync(join(tmpdir(), "logician-truncate-zero-"));
	const store = new SessionStore("zero", { baseDir: dir });
	try {
		store.append(msg("removed"));
		store.truncate(0);
		assert.deepEqual(store.load(), []);
		assert.equal(store.getMeta().messageCount, 0);
		assert.equal(store.getLeafEntryId(), undefined);
		const reopened = new SessionStore("zero", { baseDir: dir });
		assert.deepEqual(reopened.load(), []);
		reopened.close();
		store.append(msg("new root"));
		store.close();
		const restored = new SessionStore("zero", { baseDir: dir });
		assert.deepEqual(
			restored.load().map(message => message.content),
			["new root"],
		);
		assert.equal(restored.loadEntries()[0]?.parentId, undefined);
		restored.close();
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("truncate rejects invalid retention counts before changing history", () => {
	const dir = mkdtempSync(join(tmpdir(), "logician-truncate-invalid-"));
	const store = new SessionStore("invalid", { baseDir: dir });
	try {
		store.append(msg("preserved"));
		for (const count of [
			-1,
			0.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.MAX_SAFE_INTEGER + 1,
		]) {
			assert.throws(() => store.truncate(count), RangeError);
			assert.deepEqual(
				store.load().map(message => message.content),
				["preserved"],
			);
		}
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("appends after truncate land in the rewritten journal file", () => {
	// truncate() replaces the journal via an atomic rename, which swaps the
	// file's inode. A cached append handle would keep writing to the old
	// (now unlinked) inode, silently losing entries — so truncate must drop
	// the handle and the next append must open the new file.
	const dir = mkdtempSync(join(tmpdir(), "logician-flush-"));
	const store = new SessionStore("flush-trunc-append", {
		baseDir: dir,
		flushDelayMs: NEAR_NEVER_MS,
	});
	for (let i = 0; i < 5; i++) store.append(msg(`m${i}`));
	store.truncate(2);
	store.append(msg("after-truncate"));
	store.flush();
	assert.deepEqual(
		store.load().map(m => m.content),
		["m3", "m4", "after-truncate"],
	);
	// A fresh instance reads the on-disk file, not the in-memory tree.
	const reloaded = new SessionStore("flush-trunc-append", { baseDir: dir });
	assert.deepEqual(
		reloaded.load().map(m => m.content),
		["m3", "m4", "after-truncate"],
	);
});

test("append recreates the journal when its directory was removed", () => {
	const dir = mkdtempSync(join(tmpdir(), "logician-flush-"));
	const store = new SessionStore("flush-rmdir", {
		baseDir: dir,
		flushDelayMs: NEAR_NEVER_MS,
	});
	store.append(msg("before"));
	store.flush();
	rmSync(store.dirPath, { recursive: true, force: true });
	// The cached handle is stale; the next append must rebuild the directory
	// and file (ENOENT retry path) instead of throwing or writing nowhere.
	store.append(msg("after"));
	store.flush();
	const reloaded = new SessionStore("flush-rmdir", { baseDir: dir });
	assert.deepEqual(
		reloaded.load().map(m => m.content),
		["after"],
	);
});

test("close flushes pending bytes so a reloaded store sees them", () => {
	const dir = mkdtempSync(join(tmpdir(), "logician-flush-"));
	const store = new SessionStore("flush-close", {
		baseDir: dir,
		flushDelayMs: NEAR_NEVER_MS,
	});
	store.append(msg("a"));
	store.append(msg("b"));
	store.close();
	const reloaded = new SessionStore("flush-close", { baseDir: dir });
	assert.deepEqual(
		reloaded.load().map(m => m.content),
		["a", "b"],
	);
	assert.equal(reloaded.getMeta().messageCount, 2);
});
