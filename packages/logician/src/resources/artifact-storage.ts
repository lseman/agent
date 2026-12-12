import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ResourceBudget } from "../utilities/resource-budget.ts";

export interface ArtifactStorageLimits {
	maxBytes: number;
	maxFiles: number;
}
export const DEFAULT_ARTIFACT_STORAGE_LIMITS: Readonly<ArtifactStorageLimits> =
	Object.freeze({
		maxBytes: 512 * 1024 * 1024,
		maxFiles: 4096,
	});

// Serialize admission and persistence together across session managers. Bound
// pending operations so the queue cannot retain arbitrarily many input strings.
let tail: Promise<unknown> = Promise.resolve();
let pending = 0;
const queueBudget = new ResourceBudget(64 * 1024 * 1024, 16);

export async function withArtifactStorage<T>(
	root: string,
	limits: ArtifactStorageLimits,
	bytes: number,
	operation: () => Promise<T>,
	prepare?: () => Promise<void>,
): Promise<T> {
	if (pending >= 16)
		throw new Error("Artifact persistence queue is full (16 writes)");
	queueBudget.reserve(bytes, 1);
	pending++;
	const run = tail.then(async () => {
		await prepare?.();
		const budget = new ResourceBudget(limits.maxBytes, limits.maxFiles);
		// Stream directory entries rather than materializing the whole tree.
		const visit = async (directory: string, depth: number): Promise<void> => {
			if (depth > 16)
				throw new Error("Artifact storage directory nesting exceeds 16");
			const dir = await fs
				.opendir(directory)
				.catch((error: NodeJS.ErrnoException) => {
					if (error.code === "ENOENT") return null;
					throw error;
				});
			if (!dir) return;
			for await (const entry of dir) {
				const entryPath = path.join(directory, entry.name);
				if (entry.isDirectory()) {
					budget.reserve(0, 1);
					await visit(entryPath, depth + 1);
				} else {
					const stat = await fs.lstat(entryPath);
					budget.reserve(stat.size, 1);
				}
			}
		};
		await visit(root, 0);
		budget.reserve(bytes, 1);
		return operation();
	});
	tail = run.catch(() => {});
	try {
		return await run;
	} finally {
		pending--;
		queueBudget.release(bytes, 1);
	}
}
