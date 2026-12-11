import { describe, expect, test } from "bun:test";

import { recursiveChunk } from "../ingestion/chunking.ts";

describe("recursiveChunk", () => {
	test("force-split path terminates when the final window cannot advance (regression)", () => {
		// A single whitespace-free token of length 1023 with chunkSize=512 and
		// overlap=64 drives emitChunks into its force-split loop. On the final
		// window end === content.length, so breakPoint === end and the overlap
		// rewind (end - overlap) lands at or before the current start. The old
		// advance rule (`start = breakPoint - overlap; if (start <= 0) start = end`)
		// stalled here forever; the monotonic guard must jump to `end` instead.
		const text = "x".repeat(1023);
		const chunks = recursiveChunk(text, { chunkSize: 512, overlap: 64 });
		expect(chunks.length).toBeGreaterThan(0);
		for (const chunk of chunks) {
			expect(chunk.text.length).toBeGreaterThan(0);
		}
	});

	test("force-split path covers the full input with overlapping windows", () => {
		const text = "word ".repeat(200).trim(); // ~1000 chars, whitespace breaks available
		const chunks = recursiveChunk(text, { chunkSize: 512, overlap: 64 });
		expect(chunks.length).toBeGreaterThan(1);
		// Every character of the source must appear in at least one chunk.
		const covered = new Set<number>();
		for (const chunk of chunks) {
			let idx = text.indexOf(chunk.text);
			while (idx !== -1) {
				for (let i = idx; i < idx + chunk.text.length; i++) covered.add(i);
				idx = text.indexOf(chunk.text, idx + 1);
			}
		}
		expect(covered.size).toBe(text.length);
	});

	test("respects minChunkSize and assigns sequential ids", () => {
		const chunks = recursiveChunk("short.\n\n".repeat(40), {
			chunkSize: 512,
			overlap: 64,
		});
		for (const [i, chunk] of chunks.entries()) {
			expect(chunk.text.length).toBeGreaterThanOrEqual(64);
			expect(chunk.id).toContain(`_${i}`);
		}
	});
});
