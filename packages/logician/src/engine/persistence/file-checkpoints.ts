// ── File checkpoints ─────────────────────────────────────────────────────────
// Snapshot files before the agent's own tools touch them, so a /rewind
// restores the workspace alongside the conversation. One frame per prompt
// (the harness opens a frame before each turn and pops it on rewind); within
// a frame, only the FIRST write to a path records its pre-state — that is the
// state the frame restores to.
//
// Two capture layers, both recorded via the builtin tool-call hooks:
// 1. write / edit: the path's content is read before the write.
// 2. bash: the working tree is snapshotted to a git tree object (via a
//    temporary index — worktree and real index untouched) before and after
//    the command; the diff yields the paths bash mutated, and their pre-call
//    contents are recorded from the "before" tree. Only recorded paths are
//    restored; later external edits to those same paths can be overwritten.
//    Requires a git repository; gitignored and >1MB files are not captured.
//
// All git failures are silent — bash mutations are then simply not captured.
// Each conversation owns its own checkpoint stack.

import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import {
	changedSnapshotPaths,
	gitSnapshotTree,
	MAX_SNAPSHOT_BYTES,
	readBlobFromTree,
	type WorkspaceSnapshot,
} from "./checkpoints/git.ts";

// Don't snapshot files larger than this — restoring a generated artifact is
// not worth holding it in memory.
const MAX_FRAMES = 20;

interface Frame {
	// path → content before the frame's first write; null = file did not exist.
	files: Map<string, Buffer | null>;
}

export type { WorkspaceSnapshot } from "./checkpoints/git.ts";

export class FileCheckpoints {
	private readonly frames: Frame[] = [];
	private readonly captures = new WeakMap<WorkspaceSnapshot, Frame>();
	/** Open a new checkpoint frame (call before each prompt). */
	beginFileFrame(): void {
		this.frames.push({ files: new Map() });
		if (this.frames.length > MAX_FRAMES) this.frames.shift();
	}

	/** Drop all frames (new session / history reset). */
	clearFileFrames(): void {
		this.frames.length = 0;
	}

	/**
	 * Record a file's pre-write state into the current frame. No-op without an
	 * open frame, for already-recorded paths, and for oversized files.
	 */
	recordFileBeforeWrite(path: string, cwd?: string): void {
		const frame = this.frames.at(-1);
		if (!frame) return;
		const absolute = resolve(cwd ?? process.cwd(), path);
		if (frame.files.has(absolute)) return;
		try {
			const info = lstatSync(absolute);
			if (!info.isFile() || info.size > MAX_SNAPSHOT_BYTES) return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT")
				frame.files.set(absolute, null);
			return;
		}
		let descriptor: number | undefined;
		try {
			descriptor = openSync(
				absolute,
				constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
			);
			const info = fstatSync(descriptor);
			if (!info.isFile() || info.size > MAX_SNAPSHOT_BYTES) return;
			// One extra byte detects concurrent growth without reading unbounded data.
			const content = Buffer.alloc(info.size + 1);
			let length = 0;
			while (length < content.length) {
				const count = readSync(
					descriptor,
					content,
					length,
					content.length - length,
					null,
				);
				if (count === 0) break;
				length += count;
			}
			if (length === content.length) return;
			frame.files.set(absolute, content.subarray(0, length));
		} catch {
			// An unreadable or changed path is not evidence that it was absent.
		} finally {
			if (descriptor !== undefined) closeSync(descriptor);
		}
	}

	/**
	 * Snapshot the working tree before a bash call. Returns null (making the
	 * capture a no-op) outside git repositories or without an open frame.
	 */
	async snapshotBeforeBash(
		cwd?: string,
		signal?: AbortSignal,
	): Promise<WorkspaceSnapshot | null> {
		const frame = this.frames.at(-1);
		if (!frame) return null;
		const snapshot = await gitSnapshotTree(cwd ?? process.cwd(), signal);
		if (!snapshot || this.frames.at(-1) !== frame || signal?.aborted)
			return null;
		this.captures.set(snapshot, frame);
		return snapshot;
	}

	/**
	 * Diff the working tree against the pre-bash snapshot and record the pre-call
	 * state of every path the command mutated (first write per path wins, same as
	 * the write-tool layer).
	 */
	async recordBashMutations(
		before: WorkspaceSnapshot | null,
		signal?: AbortSignal,
	): Promise<void> {
		const frame = before ? this.captures.get(before) : undefined;
		if (!frame || !before || this.frames.at(-1) !== frame) return;
		this.captures.delete(before);
		try {
			const current = await gitSnapshotTree(before.root, signal);
			if (!current || current.tree === before.tree) return;

			// -z output: <status>\0<path>\0... Direction before→current, so "A"
			// means bash created the path (pre-state: did not exist).
			const parts = await changedSnapshotPaths(before, current, signal);
			for (let i = 0; i + 1 < parts.length; i += 2) {
				if (signal?.aborted || this.frames.at(-1) !== frame) return;
				const status = parts[i];
				const relPath = parts[i + 1];
				if (!relPath) continue;
				const absolute = resolve(before.root, relPath);
				if (frame.files.has(absolute)) continue;
				if (status === "A") {
					frame.files.set(absolute, null);
				} else {
					const content = await readBlobFromTree(before, relPath, signal);
					if (this.frames.at(-1) !== frame || signal?.aborted) return;
					if (content !== null && !frame.files.has(absolute))
						frame.files.set(absolute, content);
				}
			}
		} catch (_e: unknown) {
			// Best-effort: bash capture must never break tool execution.
		}
	}

	/**
	 * Pop the most recent frame and restore every recorded file to its pre-frame
	 * state (rewrite, or delete files that did not exist). Returns the number of
	 * files restored, or null when no frame exists. Restore failures are counted
	 * as not-restored but never throw.
	 */
	restoreFileFrame(): number | null {
		const frame = this.frames.pop();
		if (!frame) return null;
		let restored = 0;
		for (const [path, content] of frame.files) {
			try {
				if (content === null) rmSync(path, { force: true });
				else {
					try {
						if (!lstatSync(path).isFile()) continue;
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ENOENT") continue;
					}
					const descriptor = openSync(
						path,
						constants.O_WRONLY |
							constants.O_CREAT |
							constants.O_TRUNC |
							constants.O_NONBLOCK |
							(constants.O_NOFOLLOW ?? 0),
					);
					try {
						if (!fstatSync(descriptor).isFile()) continue;
						writeFileSync(descriptor, content);
					} finally {
						closeSync(descriptor);
					}
				}
				restored++;
			} catch (_e: unknown) {
				// Best-effort: a vanished directory or permission change must not
				// abort the remaining restores.
			}
		}
		return restored;
	}

	/** Number of files recorded in the current frame (for tests/UI). */
	currentFrameSize(): number {
		return this.frames.at(-1)?.files.size ?? 0;
	}
}
