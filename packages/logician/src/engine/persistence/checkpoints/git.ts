import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface WorkspaceSnapshot {
	readonly root: string;
	readonly tree: string;
}
export const MAX_SNAPSHOT_BYTES = 1024 * 1024;

/** Bounded async Git execution. POSIX cancellation terminates the process group. */
function git(
	root: string,
	args: string[],
	signal?: AbortSignal,
	env = process.env,
	maxBytes = 64 * 1024 * 1024,
): Promise<Buffer> {
	signal?.throwIfAborted();
	return new Promise((resolve, reject) => {
		const child = spawn("git", args, {
			cwd: root,
			env,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "ignore"],
		});
		const chunks: Buffer[] = [];
		let bytes = 0;
		let failure: Error | undefined;
		const kill = () => {
			if (!child.pid) return;
			try {
				process.kill(
					process.platform === "win32" ? child.pid : -child.pid,
					"SIGKILL",
				);
			} catch {
				try {
					child.kill("SIGKILL");
				} catch {
					/* Already exited. */
				}
			}
		};
		const abort = () => {
			failure = new Error("Checkpoint capture aborted");
			kill();
		};
		const timeout = setTimeout(() => {
			failure = new Error("Checkpoint Git timeout");
			kill();
		}, 15000);
		const cleanup = () => {
			clearTimeout(timeout);
			signal?.removeEventListener("abort", abort);
		};
		child.stdout?.on("data", (data: Buffer) => {
			if (failure) return;
			bytes += data.length;
			if (bytes > maxBytes) {
				failure = new Error("Checkpoint Git output limit exceeded");
				kill();
			} else chunks.push(data);
		});
		child.once("error", error => {
			cleanup();
			reject(error);
		});
		child.once("close", code => {
			cleanup();
			if (failure || code !== 0)
				reject(failure ?? new Error(`Checkpoint Git exited ${code}`));
			else resolve(Buffer.concat(chunks));
		});
		if (signal?.aborted) abort();
		else signal?.addEventListener("abort", abort, { once: true });
	});
}

export async function gitSnapshotTree(
	cwd: string,
	signal?: AbortSignal,
): Promise<WorkspaceSnapshot | null> {
	try {
		const root = (await git(cwd, ["rev-parse", "--show-toplevel"], signal))
			.toString("utf8")
			.replace(/\r?\n$/, "");
		const directory = await mkdtemp(join(tmpdir(), "logician-checkpoint-"));
		try {
			const env = { ...process.env, GIT_INDEX_FILE: join(directory, "index") };
			await git(root, ["add", "-A"], signal, env);
			const tree = (await git(root, ["write-tree"], signal, env))
				.toString("utf8")
				.trim();
			return { root, tree };
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	} catch {
		return null;
	}
}

export async function changedSnapshotPaths(
	before: WorkspaceSnapshot,
	after: WorkspaceSnapshot,
	signal?: AbortSignal,
): Promise<string[]> {
	return (
		await git(
			before.root,
			[
				"diff-tree",
				"-r",
				"--no-renames",
				"--name-status",
				"-z",
				before.tree,
				after.tree,
			],
			signal,
		)
	)
		.toString("utf8")
		.split("\0")
		.filter(Boolean);
}

export async function readBlobFromTree(
	snapshot: WorkspaceSnapshot,
	relPath: string,
	signal?: AbortSignal,
): Promise<Buffer | null> {
	try {
		const entry = (
			await git(
				snapshot.root,
				["ls-tree", snapshot.tree, "--", relPath],
				signal,
			)
		).toString("utf8");
		if (!/^100(?:644|755) /.test(entry)) return null;
		const size = Number(
			(
				await git(
					snapshot.root,
					["cat-file", "-s", `${snapshot.tree}:${relPath}`],
					signal,
				)
			).toString("utf8"),
		);
		if (!Number.isFinite(size) || size > MAX_SNAPSHOT_BYTES) return null;
		return await git(
			snapshot.root,
			["show", `${snapshot.tree}:${relPath}`],
			signal,
			process.env,
			MAX_SNAPSHOT_BYTES + 1,
		);
	} catch {
		return null;
	}
}
