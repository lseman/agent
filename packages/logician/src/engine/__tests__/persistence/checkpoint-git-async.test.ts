import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileCheckpoints } from "../../persistence/file-checkpoints.ts";

test("Git checkpoint capture yields to timers and responds to cancellation", () => {
	if (process.platform === "win32") return;
	const directory = mkdtempSync(join(tmpdir(), "logician-async-git-"));
	try {
		const executable = join(directory, "git");
		writeFileSync(
			executable,
			`#!/bin/sh
case "$1" in
rev-parse) printf '%s\\n' "$PWD" ;;
add) i=0; while [ ! -f "$0.release" ]; do i=$((i+1)); [ "$i" -gt 100 ] && exit 1; /bin/sleep 0.01; done ;;
write-tree) printf 'fixture-tree\\n' ;;
esac
`,
		);
		chmodSync(executable, 0o700);
		const modulePath = join(
			import.meta.dirname,
			"../../persistence/file-checkpoints.ts",
		);
		const script = `
import { FileCheckpoints } from ${JSON.stringify(modulePath)};
import { writeFileSync, unlinkSync } from "node:fs";
const owner = new FileCheckpoints(); owner.beginFileFrame();
let done = false; let timerRanBeforeCompletion = false;
const capture = owner.snapshotBeforeBash(${JSON.stringify(directory)}).then(value => { done = true; return value; });
setTimeout(() => { timerRanBeforeCompletion = !done; writeFileSync(${JSON.stringify(`${executable}.release`)}, ""); }, 20);
const snapshot = await capture;
unlinkSync(${JSON.stringify(`${executable}.release`)});
const controller = new AbortController();
const cancelled = owner.snapshotBeforeBash(${JSON.stringify(directory)}, controller.signal);
setTimeout(() => controller.abort(), 20);
console.log(JSON.stringify({ timerRanBeforeCompletion, captured: snapshot !== null, cancelled: await cancelled === null }));
`;
		const output = execFileSync(process.execPath, ["-e", script], {
			env: { ...process.env, PATH: directory },
			encoding: "utf8",
			timeout: 3000,
		});
		assert.deepEqual(JSON.parse(output), {
			timerRanBeforeCompletion: true,
			captured: true,
			cancelled: true,
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a snapshot from a cleared frame cannot populate a replacement or another owner", async () => {
	const directory = mkdtempSync(join(tmpdir(), "logician-stale-git-"));
	try {
		execFileSync("git", ["init", "-q"], { cwd: directory });
		const file = join(directory, "file");
		writeFileSync(file, "before");
		const owner = new FileCheckpoints();
		owner.beginFileFrame();
		const snapshot = await owner.snapshotBeforeBash(directory);
		assert.ok(snapshot);
		writeFileSync(file, "after");
		owner.clearFileFrames();
		owner.beginFileFrame();
		await owner.recordBashMutations(snapshot);
		assert.equal(owner.currentFrameSize(), 0);
		const other = new FileCheckpoints();
		other.beginFileFrame();
		await other.recordBashMutations(snapshot);
		assert.equal(other.currentFrameSize(), 0);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
