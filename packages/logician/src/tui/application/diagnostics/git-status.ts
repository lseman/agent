import { AsyncRefresh } from "../runtime/async-refresh.ts";
// ── Git status helpers ────────────────────────────────────────────────────
// Nonblocking, bounded Git reads and lifecycle-owned footer refreshes.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

async function git(
	args: string[],
	cwd: string,
	signal?: AbortSignal,
): Promise<string> {
	const { stdout } = await exec("git", args, {
		cwd,
		encoding: "utf8",
		timeout: 5_000,
		maxBuffer: 8 * 1024 * 1024,
		signal,
		env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
	});
	return stdout;
}

export interface GitStatusSnapshot {
	branch: string;
	commit: string;
	modified: number;
	staged: number;
	untracked: number;
	ahead: number;
	behind: number;
	addedLines: number;
	removedLines: number;
}

export function getGitStatus(
	cwd = process.cwd(),
	signal?: AbortSignal,
): Promise<GitStatusSnapshot> {
	return readGitStatus(cwd, signal, true);
}

async function readGitStatus(
	cwd: string,
	signal: AbortSignal | undefined,
	detailed: boolean,
): Promise<GitStatusSnapshot> {
	try {
		const output = await git(
			[
				"status",
				"--porcelain=v2",
				"--branch",
				...(detailed ? [] : ["--untracked-files=no"]),
			],
			cwd,
			signal,
		);
		let branch = "";
		let commit = "";
		let modified = 0;
		let staged = 0;
		let untracked = 0;
		let ahead = 0;
		let behind = 0;
		for (const line of output.split("\n")) {
			if (line.startsWith("# branch.head ")) {
				const head = line.slice("# branch.head ".length).trim();
				branch = head === "(detached)" ? "" : head;
			} else if (line.startsWith("# branch.oid ")) {
				const oid = line.slice("# branch.oid ".length).trim();
				commit = oid === "(initial)" ? "" : oid.slice(0, 8);
			} else if (line.startsWith("# branch.ab ")) {
				const match = line.match(/^# branch\.ab \+(\d+) -(\d+)/);
				if (match) {
					ahead = Number(match[1]);
					behind = Number(match[2]);
				}
			} else if (line.startsWith("1 ") || line.startsWith("2 ")) {
				// Ordinary/renamed entry: "1 XY ...path" — X is the index (staged)
				// status, Y is the worktree (unstaged) status; "." means no change.
				const xy = line.slice(2, 4);
				if (xy[0] !== ".") staged++;
				if (xy[1] !== ".") modified++;
			} else if (line.startsWith("? ")) {
				untracked++;
			}
		}
		let addedLines = 0;
		let removedLines = 0;
		if (detailed)
			try {
				const numstat = await git(["diff", "--numstat", "HEAD"], cwd, signal);
				for (const line of numstat.split("\n")) {
					const [added, removed] = line.split("\t");
					if (/^\d+$/.test(added)) addedLines += Number(added);
					if (/^\d+$/.test(removed)) removedLines += Number(removed);
				}
			} catch {}
		return {
			branch,
			commit,
			modified,
			staged,
			untracked,
			ahead,
			behind,
			addedLines,
			removedLines,
		};
	} catch {
		return {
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
	}
}

export async function getGitVersion(
	cwd = process.cwd(),
	signal?: AbortSignal,
): Promise<string> {
	const status = await readGitStatus(cwd, signal, false);
	if (!status.commit) return "";
	const dirty = status.modified || status.staged ? " dirty" : "";
	return `${status.branch || status.commit}@${status.commit}${dirty}`;
}

/** One reader at a time; refreshes during a read request one fresh follow-up. */
export class GitStatusMonitor {
	private readonly refreshes: AsyncRefresh<GitStatusSnapshot>;
	constructor(
		publish: (status: GitStatusSnapshot) => void,
		read = getGitStatus,
		cwd = process.cwd(),
	) {
		this.refreshes = new AsyncRefresh(signal => read(cwd, signal), publish);
	}
	refresh(): Promise<void> {
		return this.refreshes.refresh();
	}
	dispose(): void {
		this.refreshes.dispose();
	}
}
