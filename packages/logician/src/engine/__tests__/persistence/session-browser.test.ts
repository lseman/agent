import { test } from "bun:test";
import assert from "node:assert/strict";
import {
	appendFileSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	SessionRegistry,
	SessionStore,
} from "../../persistence/session-store.ts";

test("browser uses bounded cached previews without opening journals", () => {
	const baseDir = mkdtempSync(join(tmpdir(), "logician-browser-"));
	try {
		const session = new SessionStore("cached", { baseDir, cwd: baseDir });
		session.append({ role: "user", content: "x".repeat(1000), timestamp: 1 });
		session.close();
		// Browsing metadata remains possible even when opening history would fail.
		appendFileSync(join(session.dirPath, "messages.jsonl"), "broken\n");
		const registry = new SessionRegistry({ baseDir });
		assert.equal(
			registry.listSessionInfos(baseDir)[0]?.preview,
			"x".repeat(240),
		);
		assert.throws(() => registry.getSession("cached"));
	} finally {
		rmSync(baseDir, { recursive: true, force: true });
	}
});

test("browser pagination is deterministic, project-scoped and validates boundaries", () => {
	const baseDir = mkdtempSync(join(tmpdir(), "logician-browser-page-"));
	try {
		for (const id of ["a", "b", "c", "other"]) {
			const session = new SessionStore(id, {
				baseDir,
				cwd: id === "other" ? join(baseDir, "other") : baseDir,
			});
			session.close();
			const metaPath = join(session.dirPath, "meta.json");
			const meta = JSON.parse(readFileSync(metaPath, "utf8"));
			writeFileSync(metaPath, JSON.stringify({ ...meta, lastActivity: 10 }));
		}
		const registry = new SessionRegistry({ baseDir });
		assert.deepEqual(
			registry
				.listSessionInfos(baseDir, { offset: 1, limit: 1 })
				.map(s => s.id),
			["b"],
		);
		assert.deepEqual(registry.listSessions({ limit: 0 }), []);
		assert.deepEqual(registry.listSessions({ offset: 100 }), []);
		for (const invalid of [-1, 0.5, NaN, Infinity]) {
			assert.throws(
				() => registry.listSessions({ offset: invalid }),
				RangeError,
			);
			assert.throws(
				() => registry.listSessionInfos(baseDir, { limit: invalid }),
				RangeError,
			);
			assert.throws(() => registry.keepRecent(baseDir, invalid), RangeError);
		}
		assert.equal(registry.listSessions().length, 4);
		assert.equal(registry.keepRecent(baseDir, 0), 3);
		assert.deepEqual(
			registry.listSessions().map(s => s.id),
			["other"],
		);
	} finally {
		rmSync(baseDir, { recursive: true, force: true });
	}
});

test("preview follows durable branch checkout and truncation", () => {
	const baseDir = mkdtempSync(join(tmpdir(), "logician-browser-branch-"));
	const session = new SessionStore("branch", { baseDir, cwd: baseDir });
	const registry = new SessionRegistry({ baseDir });
	try {
		session.append({ role: "assistant", content: "root", timestamp: 1 });
		const root = session.getLeafEntryId();
		session.append({ role: "user", content: "branch A", timestamp: 2 });
		const branchA = session.getLeafEntryId();
		session.checkout(root);
		session.append({ role: "user", content: "branch B", timestamp: 3 });
		session.flush();
		assert.equal(registry.listSessionInfos(baseDir)[0]?.preview, "branch B");
		session.checkout(branchA);
		assert.equal(registry.listSessionInfos(baseDir)[0]?.preview, "branch A");
		session.append({
			role: "user",
			content: "branch C",
			timestamp: 4,
			parentId: root,
		});
		session.flush();
		assert.equal(registry.listSessionInfos(baseDir)[0]?.preview, "branch C");
		session.truncate(0);
		assert.equal(registry.listSessionInfos(baseDir)[0]?.preview, "");
	} finally {
		session.close();
		rmSync(baseDir, { recursive: true, force: true });
	}
});

test("legacy previews migrate on open without scanning history during browsing", () => {
	const baseDir = mkdtempSync(join(tmpdir(), "logician-browser-legacy-"));
	try {
		const session = new SessionStore("legacy", { baseDir, cwd: baseDir });
		session.append({ role: "user", content: "legacy question", timestamp: 1 });
		session.close();
		const metaPath = join(session.dirPath, "meta.json");
		const meta = JSON.parse(readFileSync(metaPath, "utf8"));
		meta.preview = undefined;
		writeFileSync(metaPath, JSON.stringify(meta));
		const registry = new SessionRegistry({ baseDir });
		assert.equal(registry.listSessionInfos(baseDir)[0]?.preview, "");
		registry.getSession("legacy")?.close();
		assert.equal(
			registry.listSessionInfos(baseDir)[0]?.preview,
			"legacy question",
		);
	} finally {
		rmSync(baseDir, { recursive: true, force: true });
	}
});
