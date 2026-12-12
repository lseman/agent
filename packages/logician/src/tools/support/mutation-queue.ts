// ── File mutation queue ──────────────────────────────────────────────────────────
// Serialize mutations targeting the same file (keyed by realpath), while
// mutations to different files still run in parallel.
// Ported from pi (packages/coding-agent/src/agent/tools/file-mutation-queue.ts).

import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

const fileMutationQueues = new Map<string, Promise<void>>();
let registrationQueue = Promise.resolve();

function isMissingPathError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		((error as { code?: string }).code === "ENOENT" ||
			(error as { code?: string }).code === "ENOTDIR")
	);
}

async function getMutationQueueKey(filePath: string): Promise<string> {
	const resolvedPath = resolve(filePath);
	let ancestor = resolvedPath;
	const missing: string[] = [];
	for (;;) {
		try {
			return join(await realpath(ancestor), ...missing);
		} catch (error) {
			if (!isMissingPathError(error)) throw error;
			const parent = dirname(ancestor);
			if (parent === ancestor) return resolvedPath;
			missing.unshift(basename(ancestor));
			ancestor = parent;
		}
	}
}

export async function withFileMutationQueue<T>(
	filePath: string,
	signal: AbortSignal | undefined,
	fn: () => Promise<T>,
): Promise<T> {
	signal?.throwIfAborted();
	const registration = registrationQueue.then(async () => {
		signal?.throwIfAborted();
		const key = await getMutationQueueKey(filePath);
		const currentQueue = fileMutationQueues.get(key) ?? Promise.resolve();

		let releaseNext!: () => void;
		const nextQueue = new Promise<void>(resolveQueue => {
			releaseNext = resolveQueue;
		});
		const chainedQueue = currentQueue.then(() => nextQueue);
		fileMutationQueues.set(key, chainedQueue);

		return { key, currentQueue, chainedQueue, releaseNext };
	});
	registrationQueue = registration.then(
		() => undefined,
		() => undefined,
	);

	const { key, currentQueue, chainedQueue, releaseNext } = await registration;
	await currentQueue;
	try {
		// Keep the queue slot until earlier work settles, then skip cancelled work.
		signal?.throwIfAborted();
		return await fn();
	} finally {
		releaseNext();
		if (fileMutationQueues.get(key) === chainedQueue) {
			fileMutationQueues.delete(key);
		}
	}
}
