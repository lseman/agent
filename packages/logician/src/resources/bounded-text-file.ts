import { open } from "node:fs/promises";

/** Bounded binary read for tools that need original bytes and UTF-8 snapshots. */
export async function readBoundedFile(
	filePath: string,
	maxBytes: number,
	signal?: AbortSignal,
): Promise<Buffer> {
	const file = await open(filePath, "r");
	try {
		const tooLarge = () =>
			new Error(
				`File exceeds ${maxBytes} bytes; inspect a bounded range with bash instead`,
			);
		if ((await file.stat()).size > maxBytes) throw tooLarge();
		const chunk = Buffer.alloc(64 * 1024);
		const chunks: Buffer[] = [];
		let bytes = 0;
		for (;;) {
			signal?.throwIfAborted();
			const { bytesRead } = await file.read(
				chunk,
				0,
				Math.min(chunk.length, maxBytes - bytes + 1),
			);
			if (!bytesRead) break;
			bytes += bytesRead;
			if (bytes > maxBytes) throw tooLarge();
			chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
		}
		return Buffer.concat(chunks, bytes);
	} finally {
		await file.close();
	}
}

/** Scan skipped lines without retaining them; bound selected bytes before decoding. */
export async function readBoundedTextFile(
	filePath: string,
	maxBytes: number,
	range?: { offset?: number; limit?: number },
	signal?: AbortSignal,
): Promise<string> {
	const offset = range?.offset ?? 0;
	const limit = range?.limit ?? Number.MAX_SAFE_INTEGER;
	if (
		!Number.isSafeInteger(offset) ||
		offset < 0 ||
		!Number.isSafeInteger(limit) ||
		limit < 0
	)
		throw new Error("Line ranges must use nonnegative safe integers");
	signal?.throwIfAborted();
	if (limit === 0) return "";
	const file = await open(filePath, "r");
	try {
		const tooLarge = () =>
			new Error(
				`Text selection exceeds ${maxBytes} bytes; request a smaller line range or inspect the backing file with bash`,
			);
		if (!range && (await file.stat()).size > maxBytes) throw tooLarge();
		const buffer = Buffer.alloc(64 * 1024);
		const pieces: Buffer[] = [];
		let retained = 0;
		let line = 0;
		for (;;) {
			signal?.throwIfAborted();
			const { bytesRead } = await file.read(buffer, 0, buffer.length);
			if (!bytesRead) break;
			let start = 0;
			let selectedStart = -1;
			let selectedEnd = 0;
			let complete = false;
			while (start < bytesRead) {
				const newline = buffer.indexOf(10, start);
				const hasNewline = newline >= 0 && newline < bytesRead;
				const end = hasNewline ? newline + 1 : bytesRead;
				if (line >= offset) {
					const selectionEnd =
						hasNewline && line - offset + 1 === limit ? end - 1 : end;
					const size = selectionEnd - start;
					if (retained + size > maxBytes) throw tooLarge();
					if (selectedStart < 0) selectedStart = start;
					selectedEnd = selectionEnd;
					retained += size;
				}
				start = end;
				if (hasNewline) line++;
				if (line >= offset && line - offset >= limit) {
					complete = true;
					break;
				}
			}
			if (selectedStart >= 0 && selectedEnd > selectedStart)
				pieces.push(Buffer.from(buffer.subarray(selectedStart, selectedEnd)));
			if (complete) return Buffer.concat(pieces, retained).toString("utf8");
		}
		return Buffer.concat(pieces, retained).toString("utf8");
	} finally {
		await file.close();
	}
}
