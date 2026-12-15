import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileCheckpoints } from "../../persistence/file-checkpoints.ts";

const checkpoints = new FileCheckpoints();

void test("restore rewrites a modified file and deletes a created one", async () => {
	checkpoints.clearFileFrames();
	const dir = mkdtempSync(join(tmpdir(), "fcp-"));
	const existing = join(dir, "a.txt");
	const created = join(dir, "new.txt");
	writeFileSync(existing, "before", "utf8");

	checkpoints.beginFileFrame();
	// Agent is about to write both files: record pre-states, then "write".
	checkpoints.recordFileBeforeWrite(existing, dir);
	checkpoints.recordFileBeforeWrite(created, dir);
	writeFileSync(existing, "after", "utf8");
	writeFileSync(created, "fresh", "utf8");
	assert.equal(checkpoints.currentFrameSize(), 2);

	const restored = checkpoints.restoreFileFrame();
	assert.equal(restored, 2);
	assert.equal(readFileSync(existing, "utf8"), "before");
	assert.equal(existsSync(created), false);
});

void test("only the first write per path is recorded in a frame", async () => {
	checkpoints.clearFileFrames();
	const dir = mkdtempSync(join(tmpdir(), "fcp-"));
	const file = join(dir, "a.txt");
	writeFileSync(file, "v1", "utf8");

	checkpoints.beginFileFrame();
	checkpoints.recordFileBeforeWrite(file, dir);
	writeFileSync(file, "v2", "utf8");
	checkpoints.recordFileBeforeWrite(file, dir); // second write same turn — ignored
	writeFileSync(file, "v3", "utf8");

	checkpoints.restoreFileFrame();
	assert.equal(readFileSync(file, "utf8"), "v1");
});

void test("restore with no frame returns null; recording without a frame is a no-op", async () => {
	checkpoints.clearFileFrames();
	assert.equal(checkpoints.restoreFileFrame(), null);
	checkpoints.recordFileBeforeWrite("/tmp/whatever.txt");
	assert.equal(checkpoints.currentFrameSize(), 0);
});

void test("bash mutations are captured via git snapshots and restored", async () => {
	checkpoints.clearFileFrames();
	const dir = mkdtempSync(join(tmpdir(), "fcp-git-"));
	execFileSync("git", ["init", "-q"], { cwd: dir });
	const tracked = join(dir, "tracked.txt");
	const doomed = join(dir, "doomed.txt");
	writeFileSync(tracked, "original\n", "utf8");
	writeFileSync(doomed, "delete me\n", "utf8");

	checkpoints.beginFileFrame();
	const before = await checkpoints.snapshotBeforeBash(dir);
	assert.ok(before, "snapshot must work inside a git repo");

	// Simulate what a bash command did: modify, create, delete.
	writeFileSync(tracked, "mutated by bash\n", "utf8");
	writeFileSync(join(dir, "created.txt"), "new file\n", "utf8");
	rmSync(doomed);

	await checkpoints.recordBashMutations(before);
	assert.equal(checkpoints.currentFrameSize(), 3);

	const restored = checkpoints.restoreFileFrame();
	assert.equal(restored, 3);
	assert.equal(readFileSync(tracked, "utf8"), "original\n");
	assert.equal(existsSync(join(dir, "created.txt")), false);
	assert.equal(readFileSync(doomed, "utf8"), "delete me\n");
});

void test("bash capture is a silent no-op outside git repositories", async () => {
	checkpoints.clearFileFrames();
	const dir = mkdtempSync(join(tmpdir(), "fcp-nogit-"));
	// Guard against tmpdir being inside a repo (it is not on typical systems).
	checkpoints.beginFileFrame();
	const before = await checkpoints.snapshotBeforeBash(dir);
	if (before !== null) return; // environment has a repo above tmpdir; skip
	await checkpoints.recordBashMutations(before);
	assert.equal(checkpoints.currentFrameSize(), 0);
	checkpoints.restoreFileFrame();
});

void test("bash capture never overrides an earlier write-tool record", async () => {
	checkpoints.clearFileFrames();
	const dir = mkdtempSync(join(tmpdir(), "fcp-git2-"));
	execFileSync("git", ["init", "-q"], { cwd: dir });
	const file = join(dir, "a.txt");
	writeFileSync(file, "v1\n", "utf8");

	checkpoints.beginFileFrame();
	// write tool touches it first (records v1), then bash mutates it again.
	checkpoints.recordFileBeforeWrite(file, dir);
	writeFileSync(file, "v2\n", "utf8");
	const before = await checkpoints.snapshotBeforeBash(dir);
	writeFileSync(file, "v3\n", "utf8");
	await checkpoints.recordBashMutations(before);

	checkpoints.restoreFileFrame();
	assert.equal(readFileSync(file, "utf8"), "v1\n");
});

void test("file and Git checkpoint restores preserve non-UTF8 bytes", async () => {
	const dir = mkdtempSync(join(tmpdir(), "fcp-binary-"));
	const owner = new FileCheckpoints();
	const file = join(dir, "binary");
	const original = Buffer.from([0, 255, 128, 13, 10]);
	try {
		writeFileSync(file, original);
		owner.beginFileFrame();
		owner.recordFileBeforeWrite(file);
		writeFileSync(file, "changed");
		assert.equal(owner.restoreFileFrame(), 1);
		assert.deepEqual(readFileSync(file), original);
		execFileSync("git", ["init", "-q"], { cwd: dir });
		owner.beginFileFrame();
		const before = await owner.snapshotBeforeBash(dir);
		assert.ok(before);
		writeFileSync(file, "changed again");
		await owner.recordBashMutations(before);
		assert.equal(owner.restoreFileFrame(), 1);
		assert.deepEqual(readFileSync(file), original);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

void test("broken links are not recorded as absent files or deleted by rewind", async () => {
	const { lstatSync, symlinkSync } = await import("node:fs");
	const dir = mkdtempSync(join(tmpdir(), "fcp-link-"));
	try {
		const file = join(dir, "dangling");
		symlinkSync("missing", file);
		const owner = new FileCheckpoints();
		owner.beginFileFrame();
		owner.recordFileBeforeWrite(file);
		assert.equal(owner.currentFrameSize(), 0);
		assert.equal(owner.restoreFileFrame(), 0);
		assert.equal(lstatSync(file).isSymbolicLink(), true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

void test("restore skips a replacement symlink instead of overwriting its target", async () => {
	const { symlinkSync, unlinkSync } = await import("node:fs");
	const dir = mkdtempSync(join(tmpdir(), "fcp-restore-link-"));
	try {
		const file = join(dir, "original");
		const target = join(dir, "other");
		writeFileSync(file, "before");
		writeFileSync(target, "preserve");
		const owner = new FileCheckpoints();
		owner.beginFileFrame();
		owner.recordFileBeforeWrite(file);
		unlinkSync(file);
		symlinkSync(target, file);
		assert.equal(owner.restoreFileFrame(), 0);
		assert.equal(readFileSync(target, "utf8"), "preserve");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

void test("named pipes cannot block checkpoint capture", async () => {
	if (process.platform === "win32") return;
	const dir = mkdtempSync(join(tmpdir(), "fcp-fifo-"));
	try {
		const fifo = join(dir, "pipe");
		execFileSync("mkfifo", [fifo]);
		const modulePath = join(
			import.meta.dirname,
			"../../persistence/file-checkpoints.ts",
		);
		const result = execFileSync(
			process.execPath,
			[
				"-e",
				// console.log colorizes numbers (not strings) whenever color is forced,
				// so an inherited FORCE_COLOR would prefix the frame size with ANSI codes.
				// Write the value raw so the assertion holds in any shell environment.
				`import { FileCheckpoints } from ${JSON.stringify(modulePath)}; const owner = new FileCheckpoints(); owner.beginFileFrame(); owner.recordFileBeforeWrite(${JSON.stringify(fifo)}); process.stdout.write(String(owner.currentFrameSize()));`,
			],
			{ encoding: "utf8", timeout: 2000 },
		);
		assert.equal(result.trim(), "0");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
