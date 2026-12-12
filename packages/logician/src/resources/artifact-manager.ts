// -- Session-scoped artifact storage ------------------------------------------
// Artifacts are stored in a per-session directory under .logician/artifacts/.
// Each artifact gets a sequential numeric ID (0, 1, 2, ...) and is accessible
// via local://<id> URLs (the unified local:// handler resolves numeric hosts
// to artifact entries).
//
import { createReadStream, createWriteStream } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import {
	type ArtifactStorageLimits,
	DEFAULT_ARTIFACT_STORAGE_LIMITS,
	withArtifactStorage,
} from "./artifact-storage.ts";
import { readBoundedTextFile } from "./bounded-text-file.ts";

// ── ArtifactManager ──────────────────────────────────────────────────────────

/** Sanitize a tool name for safe use as the middle segment of the artifact filename. */
function sanitizeToolType(toolType: string): string {
	return (
		toolType
			.replace(/[^A-Za-z0-9_-]+/g, "_")
			.slice(0, 64)
			.replace(/^_+|_+$/g, "") || "tool"
	);
}

/** Persist an artifact atomically: write to temp, then rename. */
async function writeArtifact(
	filePath: string,
	content: string,
): Promise<number> {
	const tmpFile = `${filePath}.tmp.${process.pid}.${Date.now()}`;
	const contentBytes = Buffer.byteLength(content, "utf-8");
	try {
		await fs.writeFile(tmpFile, content, "utf-8");
		const stat = await fs.stat(tmpFile);
		if (stat.size !== contentBytes) {
			await fs.unlink(tmpFile).catch(() => {});
			throw new Error(
				`Artifact write mismatch: expected ${contentBytes} bytes, got ${stat.size}`,
			);
		}
		await fs.rename(tmpFile, filePath);
		return contentBytes;
	} finally {
		await fs.unlink(tmpFile).catch(() => {});
	}
}

export class ArtifactManager {
	#nextId = 0;
	readonly #dir: string;
	#dirCreated = false;
	#initPromise: Promise<void> | null = null;

	constructor(
		dir: string,
		private readonly limits: ArtifactStorageLimits = DEFAULT_ARTIFACT_STORAGE_LIMITS,
		private readonly storageRoot = dir,
	) {
		this.#dir = dir;
		this.limits = { ...limits };
		// Validate limits before accepting any writes.
		if (
			![limits.maxBytes, limits.maxFiles].every(
				value => Number.isSafeInteger(value) && value > 0,
			)
		)
			throw new Error("Invalid artifact storage limits");
	}

	get dir(): string {
		return this.#dir;
	}

	async #ensureDir(): Promise<void> {
		if (!this.#dirCreated) {
			await fs.mkdir(this.#dir, { recursive: true });
			this.#dirCreated = true;
		}
		// Memoize the first-use scan so it runs exactly once.
		this.#initPromise ??= this.#scanExistingIds();
		try {
			await this.#initPromise;
		} catch (error) {
			this.#initPromise = null;
			throw error;
		}
	}

	async #scanExistingIds(): Promise<void> {
		const files = await this.listFiles();
		let maxId = -1;
		for (const file of files) {
			const match = file.match(/^(\d+)\..*\.log$/);
			if (match) {
				const id = parseInt(match[1], 10);
				if (id > maxId) maxId = id;
			}
		}
		this.#nextId = maxId + 1;
	}

	allocateId(): number {
		return this.#nextId++;
	}

	async allocatePath(toolType: string): Promise<{ id: string; path: string }> {
		await this.#ensureDir();
		await this.#scanExistingIds();
		const id = String(this.allocateId());
		const filename = `${id}.${sanitizeToolType(toolType)}.log`;
		return { id, path: path.join(this.#dir, filename) };
	}

	async save(content: string, toolType: string): Promise<string> {
		return withArtifactStorage(
			this.storageRoot,
			this.limits,
			Buffer.byteLength(content, "utf8"),
			async () => {
				const { id, path: filePath } = await this.allocatePath(toolType);
				await writeArtifact(filePath, content);
				return id;
			},
			() => this.#ensureDir(),
		);
	}

	/** Retain a capture without loading its contents into the JS heap. */
	async saveFile(sourcePath: string, toolType: string): Promise<string> {
		const size = (await fs.stat(sourcePath)).size;
		return withArtifactStorage(
			this.storageRoot,
			this.limits,
			size,
			async () => {
				const { id, path: filePath } = await this.allocatePath(toolType);
				const temporary = `${filePath}.tmp`;
				try {
					if (size === 0) await fs.writeFile(temporary, "");
					else
						await pipeline(
							createReadStream(sourcePath, { start: 0, end: size - 1 }),
							createWriteStream(temporary, { flags: "wx" }),
						);
					if ((await fs.stat(temporary)).size !== size)
						throw new Error("Artifact source changed while copying");
					await fs.rename(temporary, filePath);
					return id;
				} finally {
					await fs.unlink(temporary).catch(() => {});
				}
			},
			() => this.#ensureDir(),
		);
	}

	async exists(id: string): Promise<boolean> {
		return (await this.getPath(id)) !== null;
	}

	async listFiles(): Promise<string[]> {
		try {
			const files: string[] = [];
			for await (const entry of await fs.opendir(this.#dir)) {
				if (files.length >= this.limits.maxFiles)
					throw new Error("Artifact directory entry quota exceeded");
				files.push(entry.name);
			}
			return files;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
	}

	async getPath(id: string): Promise<string | null> {
		const files = await this.listFiles();
		const match = files.find(f => f.startsWith(`${id}.`) && f.endsWith(".log"));
		return match ? path.join(this.#dir, match) : null;
	}

	/** Read artifact content by ID. */
	async read(id: string): Promise<string | null> {
		const filePath = await this.getPath(id);
		if (!filePath) return null;
		try {
			return await readBoundedTextFile(filePath, 8 * 1024 * 1024);
		} catch {
			return null;
		}
	}

	/** List available artifact IDs sorted numerically. */
	async listIds(): Promise<string[]> {
		const files = await this.listFiles();
		const ids = new Set<string>();
		for (const file of files) {
			const match = file.match(/^(\d+)\..*\.log$/);
			if (match) ids.add(match[1]);
		}
		return [...ids].sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
	}
}

/** Construct the artifact store owned by one session. No initialization phase. */
export function createSessionArtifactManager({
	cwd,
	sessionId,
	limits,
}: {
	cwd: string;
	sessionId: string;
	limits?: ArtifactStorageLimits;
}): ArtifactManager {
	if (
		!sessionId.trim() ||
		sessionId === "." ||
		sessionId === ".." ||
		/[\\/\0]/.test(sessionId)
	)
		throw new Error("Artifact session ID must be a non-empty path segment");
	const root = path.join(cwd, ".logician", "artifacts");
	return new ArtifactManager(path.join(root, sessionId), limits, root);
}

/** A session manager or a getter for hosts that switch conversations while idle. */
export type ArtifactSource = ArtifactManager | (() => ArtifactManager);
export function resolveArtifactManager(
	source?: ArtifactSource,
): ArtifactManager | undefined {
	return typeof source === "function" ? source() : source;
}
