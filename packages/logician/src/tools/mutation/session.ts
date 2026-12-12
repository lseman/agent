// ── MutationSession — session-owned file mutation module ───────────────────────
// A single, session-scoped module that unifies all file mutation paths (exact-text,
// hashline, AST, write-file). It provides versioned mutation handles, stale
// rejection, path policy, atomic writes, and diagnostic events.
//
// Format parsers (edit-file.ts, hashline.ts, ast-edit.ts) produce MutationProposal
// objects; the session owns the lifecycle: begin → apply/preview → commit.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	type AtomicWriteOptions,
	atomicWriteFile,
} from "../../utilities/atomic-write.ts";
import { generateEditDiffs } from "../../utilities/diff-utils.ts";
import { ensureInsideCwd } from "../../utilities/path-utils.ts";
import type { EditStore } from "../support/edit-store.ts";

// ── Core types ────────────────────────────────────────────────────────────────

export interface MutationProposal {
	/** Absolute file path (already resolved through path policy). */
	path: string;
	/** Byte-identical content observed before the mutation. */
	before: string;
	/** SHA-256 hash of `before`. */
	beforeHash: string;
	/** New content after applying the edit. */
	after: string;
	/** Whether this is a new file being created. */
	newFile?: boolean;
}

export interface MutationResult {
	/** Whether content was written to disk. */
	applied: boolean;
	/** Whether content differs or a new file is created. */
	changed: boolean;
	/** Absolute path of the affected file. */
	path: string;
	/** SHA-256 hash of `before`. */
	beforeHash: string;
	/** SHA-256 hash of `after`. */
	afterHash: string;
	/** Number of lines changed (heuristic: max of before/after line counts). */
	linesChanged: number;
	/** Number of files affected (always 1 for single-file proposals). */
	filesAffected: number;
	/** Unified diff string. */
	diff: string;
	/** Error message if the mutation failed (applied may still be true for partial failures). */
	error?: string;
}

export function mutationReceipt(result: MutationResult) {
	return {
		kind: "mutation" as const,
		applied: result.applied,
		changed: result.changed,
		paths: result.filesAffected > 0 ? [result.path] : [],
		filesAffected: result.filesAffected,
		revisions:
			result.filesAffected > 0
				? [
						{
							path: result.path,
							beforeHash: result.beforeHash,
							afterHash: result.afterHash,
						},
					]
				: [],
		...(result.error ? { error: result.error } : {}),
	};
}

export interface MutationHandle {
	/** Monotonically increasing version for this path. */
	version: number;
	/** Returns true if a newer handle has superseded this one. */
	isStale(): boolean;
}

export interface MutationPathPolicy {
	/** Lifetime of the tool call that owns these mutations. */
	signal?: AbortSignal;
	/** Allowed absolute paths. */
	allowedPaths?: string[];
	/** Allow all paths regardless of allowedPaths. */
	allowAllPaths?: boolean;
}

export interface MutationDiagnosticEvent {
	/** Absolute file path. */
	path: string;
	/** Summary text. */
	summary: string;
	/** Diagnostic messages (LSP format). */
	messages: string[];
	/** Whether the diagnostics errored. */
	errored: boolean;
	/** Staleness check — returns true if this event belongs to an older mutation. */
	isStale: () => boolean;
}

// ── MutationSession ───────────────────────────────────────────────────────────

/**
 * Session-scoped mutation coordinator. All file mutations flow through here.
 */
export class MutationSession {
	readonly #store: EditStore;
	readonly #cwd: string;
	readonly #policy: MutationPathPolicy;

	/** Version counters per file path. */
	readonly #versions = new Map<string, number>();
	/** Latest version for each path at time of last mutation. */
	readonly #mutationVersions = new Map<string, number>();
	/** Pending diagnostic callbacks. */
	readonly #pendingDiagnostics = new Map<string, MutationDiagnosticEvent>();

	constructor(store: EditStore, cwd: string, policy: MutationPathPolicy = {}) {
		this.#store = store;
		this.#cwd = cwd;
		this.#policy = policy;
	}

	/**
	 * Begin a mutation on a file. Returns a handle for version tracking.
	 * The handle's version increments on each subsequent begin for the same path.
	 */
	begin(filePath: string): MutationHandle {
		const key = this.#normalizePath(filePath);
		const version = (this.#versions.get(key) ?? 0) + 1;
		this.#versions.set(key, version);

		return {
			version,
			isStale: () => this.#mutationVersions.get(key) !== version,
		};
	}

	/**
	 * Apply a mutation proposal. Validates path policy, stale detection,
	 * and writes atomically. Returns the result with applied/changed status.
	 */
	async apply(
		proposal: MutationProposal,
		writeOptions?: AtomicWriteOptions,
	): Promise<MutationResult> {
		const signal =
			this.#policy.signal && writeOptions?.signal
				? AbortSignal.any([this.#policy.signal, writeOptions.signal])
				: (this.#policy.signal ?? writeOptions?.signal);
		signal?.throwIfAborted();
		// ── Path policy validation ───────────────────────────────────────────
		const resolved = proposal.path.startsWith("/")
			? proposal.path
			: path.resolve(this.#cwd, proposal.path);
		ensureInsideCwd(
			this.#cwd,
			resolved,
			this.#policy.allowedPaths,
			this.#policy.allowAllPaths,
		);

		const beforeHash = this.#hash(proposal.before);
		const afterHash = this.#hash(proposal.after);
		const changed = proposal.newFile === true || beforeHash !== afterHash;
		const linesChanged = changed
			? Math.max(
					proposal.after === "" ? 0 : proposal.after.split("\n").length,
					proposal.before === "" ? 0 : proposal.before.split("\n").length,
				)
			: 0;

		// ── Skip if no actual change ─────────────────────────────────────────
		if (!changed) {
			return {
				applied: false,
				changed: false,
				path: resolved,
				beforeHash,
				afterHash,
				linesChanged: 0,
				filesAffected: 0,
				diff: "",
			};
		}

		// ── Stale detection ──────────────────────────────────────────────────
		// Re-read the file to verify it hasn't changed since we observed `before`.
		// For new files, the file must not exist.
		if (proposal.newFile) {
			if (fs.existsSync(resolved)) {
				return {
					applied: false,
					changed: true,
					path: resolved,
					beforeHash,
					afterHash,
					linesChanged,
					filesAffected: 0,
					diff: (
						await generateEditDiffs(resolved, proposal.before, proposal.after)
					).diff,
					error: `${resolved} already exists. Cannot create new file.`,
				};
			}
		} else {
			// Stale detection: only applies when the file already exists.
			// For new files, the file must not exist (checked above), so skip re-read.
			if (fs.existsSync(resolved)) {
				const current = fs.readFileSync(resolved, "utf8");
				const currentHash = this.#hash(current);
				if (currentHash !== beforeHash) {
					return {
						applied: false,
						changed: true,
						path: resolved,
						beforeHash,
						afterHash,
						linesChanged,
						filesAffected: 0,
						diff: (
							await generateEditDiffs(resolved, proposal.before, proposal.after)
						).diff,
						error: `${resolved} has been modified since it was last read. Read it again before editing.`,
					};
				}
			}
		}

		// ── Atomic write ─────────────────────────────────────────────────────
		let applied = false;
		try {
			const opts = {
				...writeOptions,
				signal,
				expectedContent: changed ? proposal.before : undefined,
				expectedMissing:
					proposal.newFile === true || writeOptions?.expectedMissing,
			};
			await atomicWriteFile(resolved, proposal.after, opts);
			applied = true;

			// Clear the snapshot in the edit store so stale detection is reset.
			this.#store.clearSnapshot(resolved);

			// Update the mutation version for this path.
			const normalizedPath = this.#normalizePath(resolved);
			this.#mutationVersions.set(
				normalizedPath,
				(this.#mutationVersions.get(normalizedPath) ?? 0) + 1,
			);

			const diff = (
				await generateEditDiffs(resolved, proposal.before, proposal.after)
			).diff;

			return {
				applied: true,
				changed: true,
				path: resolved,
				beforeHash,
				afterHash,
				linesChanged,
				filesAffected: 1,
				diff,
			};
		} catch (error: unknown) {
			const errorMessage =
				error instanceof Error ? error.message : String(error);
			return {
				applied,
				changed: true,
				path: resolved,
				beforeHash,
				afterHash,
				linesChanged,
				filesAffected: applied ? 1 : 0,
				diff: (
					await generateEditDiffs(
						resolved,
						proposal.before,
						proposal.after,
					).catch(() => ({ diff: "" }))
				).diff,
				error: applied
					? `Wrote ${resolved}, but post-write processing failed: ${errorMessage}`
					: `Failed to write ${resolved}: ${errorMessage}`,
			};
		}
	}

	/**
	 * Delete a file. Validates path policy and re-verifies `beforeHash`
	 * against the file's current content before removing it (same staleness
	 * contract as `apply`).
	 */
	async delete(filePath: string, before: string): Promise<MutationResult> {
		this.#policy.signal?.throwIfAborted();
		const resolved = filePath.startsWith("/")
			? filePath
			: path.resolve(this.#cwd, filePath);
		ensureInsideCwd(
			this.#cwd,
			resolved,
			this.#policy.allowedPaths,
			this.#policy.allowAllPaths,
		);

		const beforeHash = this.#hash(before);
		const afterHash = this.#hash("");

		if (!fs.existsSync(resolved)) {
			return {
				applied: false,
				changed: false,
				path: resolved,
				beforeHash,
				afterHash,
				linesChanged: 0,
				filesAffected: 0,
				diff: "",
				error: `${resolved} does not exist.`,
			};
		}
		const current = fs.readFileSync(resolved, "utf8");
		if (this.#hash(current) !== beforeHash) {
			return {
				applied: false,
				changed: true,
				path: resolved,
				beforeHash,
				afterHash,
				linesChanged: 0,
				filesAffected: 0,
				diff: "",
				error: `${resolved} has been modified since it was last read. Read it again before editing.`,
			};
		}

		let applied = false;
		try {
			this.#policy.signal?.throwIfAborted();
			await fs.promises.unlink(resolved);
			applied = true;
			this.#store.clearSnapshot(resolved);
			const normalizedPath = this.#normalizePath(resolved);
			this.#mutationVersions.set(
				normalizedPath,
				(this.#mutationVersions.get(normalizedPath) ?? 0) + 1,
			);
			return {
				applied: true,
				changed: true,
				path: resolved,
				beforeHash,
				afterHash,
				linesChanged: current.split("\n").length,
				filesAffected: 1,
				diff: "",
			};
		} catch (error: unknown) {
			const errorMessage =
				error instanceof Error ? error.message : String(error);
			return {
				applied,
				changed: true,
				path: resolved,
				beforeHash,
				afterHash,
				linesChanged: applied ? current.split("\n").length : 0,
				filesAffected: applied ? 1 : 0,
				diff: "",
				error: applied
					? `Deleted ${resolved}, but post-delete processing failed: ${errorMessage}`
					: `Failed to delete ${resolved}: ${errorMessage}`,
			};
		}
	}

	/**
	 * Move/rename a file. Validates path policy for both endpoints, requires
	 * the destination to not already exist, and re-verifies `beforeHash`
	 * against the source's current content before moving it.
	 */
	async move(
		fromPath: string,
		toPath: string,
		before: string,
	): Promise<MutationResult> {
		this.#policy.signal?.throwIfAborted();
		const resolvedFrom = fromPath.startsWith("/")
			? fromPath
			: path.resolve(this.#cwd, fromPath);
		const resolvedTo = toPath.startsWith("/")
			? toPath
			: path.resolve(this.#cwd, toPath);
		ensureInsideCwd(
			this.#cwd,
			resolvedFrom,
			this.#policy.allowedPaths,
			this.#policy.allowAllPaths,
		);
		ensureInsideCwd(
			this.#cwd,
			resolvedTo,
			this.#policy.allowedPaths,
			this.#policy.allowAllPaths,
		);

		const beforeHash = this.#hash(before);
		const afterHash = beforeHash;

		if (!fs.existsSync(resolvedFrom)) {
			return {
				applied: false,
				changed: false,
				path: resolvedFrom,
				beforeHash,
				afterHash,
				linesChanged: 0,
				filesAffected: 0,
				diff: "",
				error: `${resolvedFrom} does not exist.`,
			};
		}
		const current = fs.readFileSync(resolvedFrom, "utf8");
		if (this.#hash(current) !== beforeHash) {
			return {
				applied: false,
				changed: true,
				path: resolvedFrom,
				beforeHash,
				afterHash,
				linesChanged: 0,
				filesAffected: 0,
				diff: "",
				error: `${resolvedFrom} has been modified since it was last read. Read it again before editing.`,
			};
		}
		if (fs.existsSync(resolvedTo)) {
			return {
				applied: false,
				changed: true,
				path: resolvedTo,
				beforeHash,
				afterHash,
				linesChanged: 0,
				filesAffected: 0,
				diff: "",
				error: `${resolvedTo} already exists. Cannot move over an existing file.`,
			};
		}

		let applied = false;
		try {
			await fs.promises.mkdir(path.dirname(resolvedTo), { recursive: true });
			this.#policy.signal?.throwIfAborted();
			await fs.promises.rename(resolvedFrom, resolvedTo);
			applied = true;
			this.#store.clearSnapshot(resolvedFrom);
			this.#store.clearSnapshot(resolvedTo);
			for (const resolved of [resolvedFrom, resolvedTo]) {
				const normalizedPath = this.#normalizePath(resolved);
				this.#mutationVersions.set(
					normalizedPath,
					(this.#mutationVersions.get(normalizedPath) ?? 0) + 1,
				);
			}
			return {
				applied: true,
				changed: true,
				path: resolvedTo,
				beforeHash,
				afterHash,
				linesChanged: 0,
				filesAffected: 1,
				diff: "",
			};
		} catch (error: unknown) {
			const errorMessage =
				error instanceof Error ? error.message : String(error);
			return {
				applied,
				changed: true,
				path: applied ? resolvedTo : resolvedFrom,
				beforeHash,
				afterHash,
				linesChanged: 0,
				filesAffected: applied ? 1 : 0,
				diff: "",
				error: applied
					? `Moved ${resolvedFrom} to ${resolvedTo}, but post-move processing failed: ${errorMessage}`
					: `Failed to move ${resolvedFrom} to ${resolvedTo}: ${errorMessage}`,
			};
		}
	}

	/**
	 * Register a deferred diagnostic event for later injection into the LSP flow.
	 * Returns a handle that can be used to check staleness.
	 */
	registerDiagnostic(
		path: string,
		summary: string,
		messages: string[],
		errored: boolean,
	): MutationDiagnosticEvent {
		const version =
			(this.#mutationVersions.get(this.#normalizePath(path)) ?? 0) + 1;
		this.#mutationVersions.set(this.#normalizePath(path), version);

		const entry: MutationDiagnosticEvent = {
			path,
			summary,
			messages,
			errored,
			isStale: () =>
				this.#mutationVersions.get(this.#normalizePath(path)) !== version,
		};

		this.#pendingDiagnostics.set(path, entry);
		return entry;
	}

	/**
	 * Get the pending diagnostic event for a path, if one exists.
	 */
	getDiagnostic(path: string): MutationDiagnosticEvent | undefined {
		return this.#pendingDiagnostics.get(path);
	}

	/**
	 * Clear all pending diagnostics for a path (consumes the event).
	 */
	clearDiagnostic(path: string): void {
		this.#pendingDiagnostics.delete(path);
	}

	/**
	 * Record a snapshot for a file (used after read operations).
	 */
	recordSnapshot(filePath: string, content: string): void {
		this.#store.recordSnapshot(filePath, content);
	}

	/**
	 * Check if a file is stale since last snapshot.
	 */
	checkStale(filePath: string): string | undefined {
		return this.#store.checkStale(filePath);
	}

	// ── Internal helpers ───────────────────────────────────────────────────────

	#hash(content: string): string {
		return createHash("sha256").update(content, "utf-8").digest("hex");
	}

	#normalizePath(filePath: string): string {
		try {
			return fs.realpathSync(filePath);
		} catch {
			return filePath;
		}
	}
}

// ── Factory ────────────────────────────────────────────────────────────────────

/**
 * Create a new mutation session.
 */
export function createMutationSession(
	store: EditStore,
	cwd: string,
	policy?: MutationPathPolicy,
): MutationSession {
	return new MutationSession(store, cwd, policy);
}
