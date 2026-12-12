import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	GitStatusMonitor,
	getGitStatus,
} from "../application/diagnostics/git-status.ts";

describe("asynchronous Git diagnostics", () => {
	test("reports staged, unstaged and untracked files, including an unborn branch", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "logician-git-"));
		try {
			execFileSync("git", ["init", "-b", "main", cwd], { stdio: "ignore" });
			writeFileSync(join(cwd, "staged.txt"), "staged\n");
			execFileSync("git", ["add", "staged.txt"], { cwd });
			writeFileSync(join(cwd, "staged.txt"), "changed\n");
			writeFileSync(join(cwd, "untracked.txt"), "new\n");
			const result = await getGitStatus(cwd);
			expect(result).toMatchObject({
				branch: "main",
				commit: "",
				staged: 1,
				modified: 1,
				untracked: 1,
				addedLines: 0,
			});
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
	test("coalesces bursts without losing a refresh requested during a read", async () => {
		const pending: Array<
			(value: Awaited<ReturnType<typeof getGitStatus>>) => void
		> = [];
		const snapshots: string[] = [];
		const monitor = new GitStatusMonitor(
			s => snapshots.push(s.branch),
			() => new Promise(resolve => pending.push(resolve)),
		);
		const first = monitor.refresh();
		for (let i = 0; i < 100; i++) expect(monitor.refresh()).toBe(first);
		expect(pending).toHaveLength(1);
		const status = {
			branch: "before",
			commit: "",
			modified: 0,
			staged: 0,
			untracked: 0,
			ahead: 0,
			behind: 0,
			addedLines: 0,
			removedLines: 0,
		};
		pending[0](status);
		await Promise.resolve();
		expect(pending).toHaveLength(2);
		pending[1]({ ...status, branch: "after" });
		await first;
		expect(snapshots).toEqual(["before", "after"]);
		monitor.dispose();
	});
	test("disposal aborts work and suppresses stale publications", async () => {
		let resolveRead!: (value: Awaited<ReturnType<typeof getGitStatus>>) => void;
		let signal: AbortSignal | undefined;
		let published = false;
		const monitor = new GitStatusMonitor(
			() => {
				published = true;
			},
			(_cwd, inputSignal) => {
				signal = inputSignal;
				return new Promise(resolve => {
					resolveRead = resolve;
				});
			},
		);
		const work = monitor.refresh();
		monitor.dispose();
		expect(signal?.aborted).toBe(true);
		resolveRead({
			branch: "late",
			commit: "",
			modified: 0,
			staged: 0,
			untracked: 0,
			ahead: 0,
			behind: 0,
			addedLines: 0,
			removedLines: 0,
		});
		await work;
		await monitor.refresh();
		expect(published).toBe(false);
	});
});

test("a refresh queued at publication completion is drained before the original refresh settles", async () => {
	let reads = 0;
	const published: string[] = [];
	const status = {
		branch: "",
		commit: "",
		modified: 0,
		staged: 0,
		untracked: 0,
		ahead: 0,
		behind: 0,
		addedLines: 0,
		removedLines: 0,
	};
	const monitor = new GitStatusMonitor(
		snapshot => {
			published.push(snapshot.branch);
			if (published.length === 1)
				queueMicrotask(() => {
					void monitor.refresh();
				});
		},
		async () => ({ ...status, branch: String(++reads) }),
	);
	try {
		await monitor.refresh();
		expect(reads).toBe(2);
		expect(published).toEqual(["1", "2"]);
	} finally {
		monitor.dispose();
	}
});

test("disposal at publication completion prevents a queued follow-up read", async () => {
	let reads = 0;
	const status = {
		branch: "",
		commit: "",
		modified: 0,
		staged: 0,
		untracked: 0,
		ahead: 0,
		behind: 0,
		addedLines: 0,
		removedLines: 0,
	};
	const monitor = new GitStatusMonitor(
		() =>
			queueMicrotask(() => {
				void monitor.refresh();
				monitor.dispose();
			}),
		async () => {
			reads++;
			return status;
		},
	);
	await monitor.refresh();
	expect(reads).toBe(1);
	await monitor.refresh();
	expect(reads).toBe(1);
});
