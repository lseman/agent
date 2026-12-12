import { randomUUID } from "node:crypto";
import {
	appendFile,
	chmod,
	lstat,
	open,
	readFile,
	rename,
	stat,
	unlink,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export interface AtomicWriteOptions {
	signal?: AbortSignal;
	/** Exact content observed before computing the replacement. */
	expectedContent?: string;
	/** Fail if another process creates the target before the rename. */
	expectedMissing?: boolean;
	/** Skip the expectedContent verification check entirely. */
	skipContentCheck?: boolean;
}

/**
 * Replace a regular file through a same-directory temporary file and rename.
 * Existing permissions are preserved. Symbolic links are rejected explicitly
 * so an edit cannot unexpectedly replace a link instead of its target.
 */
export async function atomicWriteFile(
	filePath: string,
	content: string,
	options: AtomicWriteOptions = {},
): Promise<void> {
	options.signal?.throwIfAborted();
	let mode: number | undefined;
	try {
		const linkInfo = await lstat(filePath);
		if (linkInfo.isSymbolicLink()) {
			throw new Error(`Refusing to replace symbolic link: ${filePath}`);
		}
		mode = (await stat(filePath)).mode;
	} catch (error) {
		if (
			!(
				typeof error === "object" &&
				error !== null &&
				"code" in error &&
				error.code === "ENOENT"
			)
		) {
			throw error;
		}
	}

	const tempPath = join(
		dirname(filePath),
		`.${basename(filePath)}.logician-${process.pid}-${randomUUID()}.tmp`,
	);
	let tempCreated = false;
	try {
		options.signal?.throwIfAborted();
		const handle = await open(tempPath, "wx", mode);
		tempCreated = true;
		try {
			await handle.writeFile(content, "utf8");
			await handle.sync();
		} finally {
			await handle.close();
		}

		if (
			options.expectedContent !== undefined &&
			!options.skipContentCheck &&
			!options.expectedMissing
		) {
			const current = await readFile(filePath, "utf8");
			if (current !== options.expectedContent)
				throw new Error(
					`${filePath} changed while the write was being prepared. Read it again before overwriting.`,
				);
		}
		if (options.expectedMissing) {
			try {
				await lstat(filePath);
				throw new Error(
					`${filePath} was created while the write was being prepared. Read it before overwriting.`,
				);
			} catch (error) {
				if (
					!(
						typeof error === "object" &&
						error !== null &&
						"code" in error &&
						error.code === "ENOENT"
					)
				) {
					throw error;
				}
			}
		}

		if (mode !== undefined) await chmod(tempPath, mode);
		options.signal?.throwIfAborted();
		await rename(tempPath, filePath);
		tempCreated = false;
	} finally {
		if (tempCreated) await unlink(tempPath).catch(() => {});
	}
}

/**
 * Append content to a file, creating it (and parent directories) if missing.
 * Not atomic across the whole file the way atomicWriteFile is — intended for
 * incrementally streaming a large file across multiple tool calls, each call
 * appending the byte-length it actually wrote to `expectedSizeBefore` so a
 * concurrent writer racing the same path is still detected.
 */
export async function appendToFile(
	filePath: string,
	chunk: string,
	options: { expectedSizeBefore?: number; signal?: AbortSignal } = {},
): Promise<{ newSize: number }> {
	options.signal?.throwIfAborted();
	const linkInfo = await lstat(filePath).catch(() => null);
	if (linkInfo?.isSymbolicLink()) {
		throw new Error(`Refusing to append to symbolic link: ${filePath}`);
	}
	if (options.expectedSizeBefore !== undefined) {
		const currentSize = linkInfo?.size ?? 0;
		if (currentSize !== options.expectedSizeBefore) {
			throw new Error(
				`${filePath} size changed on disk (expected ${options.expectedSizeBefore} bytes, found ${currentSize}) ` +
					"— another writer touched this file. Re-read it before continuing to append.",
			);
		}
	}
	options.signal?.throwIfAborted();
	await appendFile(filePath, chunk, "utf8");
	const after = await stat(filePath);
	return { newSize: after.size };
}
