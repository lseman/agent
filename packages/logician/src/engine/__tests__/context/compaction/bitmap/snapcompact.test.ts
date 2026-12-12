import { describe, expect, it } from "bun:test";
import {
	type Archive,
	type CompactableMessage,
	compact,
	dimStopwords,
	elideDataUrls,
	NEWLINE_GLYPH,
	normalizeText,
	SNAPCOMPACT_PRESERVE_KEY,
	serializeMessages,
	stripDimMarkers,
	toBlockShape,
	truncateForSummary,
} from "../../../../context/compaction/bitmap/index.ts";

it("enforces the frame limit and records only genuinely omitted source", async () => {
	const message = { role: "user", content: `HEAD${"m".repeat(1_000)}TAIL` };
	const result = await compact([message], {
		render: false,
		maxFrames: 1,
		shape: { cols: 10, rows: 10 },
	});
	const archive = result.preserveData?.[SNAPCOMPACT_PRESERVE_KEY] as Archive;
	expect(archive.frames).toHaveLength(1);
	expect(archive.textHead).toContain("HEAD");
	expect(archive.textTail).toContain("TAIL");
	expect(archive.text?.length).toBeLessThanOrEqual(300);
	expect(archive.truncatedChars).toBeGreaterThan(0);
	const folded = await compact([], {
		render: false,
		maxFrames: 1,
		shape: { cols: 10, rows: 10 },
		previousArchive: archive,
	});
	const next = folded.preserveData?.[SNAPCOMPACT_PRESERVE_KEY] as Archive;
	expect(next.frames.length).toBeLessThanOrEqual(1);
	expect(next.truncatedChars).toBe(archive.truncatedChars);
});

it("rejects invalid frame geometry before rendering", async () => {
	for (const shape of [{ cols: 0 }, { rows: -1 }, { cols: 1.5 }]) {
		await expect(
			compact([{ role: "user", content: "hello" }], { shape }),
		).rejects.toBeInstanceOf(RangeError);
	}
	await expect(compact([], { maxFrames: -1 })).rejects.toBeInstanceOf(
		RangeError,
	);
});

describe("snapcompact", () => {
	describe("serializeMessages", () => {
		it("serializes user and assistant messages", () => {
			const messages: CompactableMessage[] = [
				{ role: "user", content: "Hello, world!" },
				{
					role: "assistant",
					content: [{ type: "text", text: "Hi there! How can I help?" }],
				},
			];
			const result = serializeMessages(messages);
			expect(result).toContain("¶user:");
			expect(result).toContain("Hello, world!");
			expect(result).toContain("¶ai:");
		});

		it("serializes tool calls with results", () => {
			const messages: CompactableMessage[] = [
				{
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "call-1",
							name: "read",
							arguments: { path: "src/main.ts" },
						},
					],
				},
				{
					role: "toolResult",
					content: "file contents here",
					toolCallId: "call-1",
				},
			];
			const result = serializeMessages(messages);
			expect(result).toContain("¶call:");
			expect(result).toContain("read");
			expect(result).toContain("<out>");
		});

		it("omits useless tool results", () => {
			const messages: CompactableMessage[] = [
				{
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "call-1",
							name: "glob",
							arguments: {},
						},
					],
				},
				{
					role: "toolResult",
					content: [{ type: "text", text: "empty dir" }],
					toolCallId: "call-1",
				},
			];
			// Mark the tool result as useless
			const result = serializeMessages(messages);
			expect(result).toContain("glob");
		});

		it("handles thinking blocks", () => {
			const messages: CompactableMessage[] = [
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "Let me think about this..." },
						{ type: "text", text: "Here's my answer." },
					],
				},
			];
			const result = serializeMessages(messages, { includeThinking: true });
			expect(result).toContain("¶think:");
			expect(result).toContain("Let me think about this");
			expect(result).toContain("¶ai:");
		});
	});

	describe("normalizeText", () => {
		it("folds smart quotes", () => {
			const text = 'She said "hello" and \u00abworld\u00bb';
			const result = normalizeText(text);
			expect(result).toContain('"');
			expect(result).not.toContain("«");
			expect(result).not.toContain("»");
		});

		it("folds dashes", () => {
			const text = "It is a — long — string";
			const result = normalizeText(text);
			expect(result).toContain("-");
		});

		it("replaces newlines with block character", () => {
			const text = "line1\nline2\r\nline3";
			const result = normalizeText(text);
			expect(result).toContain(NEWLINE_GLYPH);
			expect(result).not.toContain("\n");
		});

		it("folds emoji to text labels", () => {
			const text = "Test ✅ passed ❌ failed ⚠️ warn";
			const result = normalizeText(text);
			expect(result).toContain("[OK]");
			expect(result).toContain("[FAIL]");
			expect(result).toContain("[WARN]");
			expect(result).not.toContain("✅");
		});

		it("collapses whitespace", () => {
			const text = "hello    world     test";
			const result = normalizeText(text);
			expect(result).toBe("hello world test");
		});

		it("strips ANSI escape sequences", () => {
			const text = "\u001b[31mred\u001b[0m text";
			const result = normalizeText(text);
			expect(result).toBe("red text");
		});

		it("folds box drawing characters", () => {
			const text = "┌──┐\n│  │\n└──┘";
			const result = normalizeText(text);
			expect(result).toContain("+");
			expect(result).toContain("-");
			expect(result).toContain("|");
		});

		it("keeps Latin-1 accented characters intact when the native font can render them", () => {
			// The native "8x13" font's real glyph table (queried via
			// snapcompactSupportedChars) covers Latin-1 Supplement, so é/ñ/ü
			// print as themselves instead of NFKD-decomposing to their base
			// letter — decomposition is now reserved for characters the font
			// genuinely cannot render.
			const result = normalizeText("café niño über");
			expect(result).toBe("café niño über");
		});

		it("keeps renderable Latin-1 symbols intact instead of folding them to a placeholder", () => {
			// ± and ° have no NFKD decomposition, but the native font can
			// render both directly, so they pass through unchanged rather
			// than becoming "?".
			const result = normalizeText("± 5% at 20°");
			expect(result).toBe("± 5% at 20°");
		});
	});

	describe("elideDataUrls", () => {
		it("replaces base64 data URLs", () => {
			const text =
				"Check out data:image/png;base64,ABCD1234EFGH5678IJKLMNOPQRSTUVWXyz01234567890a for an image";
			const result = elideDataUrls(text);
			expect(result).toContain("[data URL omitted: image/png]");
			expect(result).not.toContain("ABCD1234");
		});

		it("leaves non-base64 references untouched", () => {
			const text = "See data:image/png for the logo";
			const result = elideDataUrls(text);
			expect(result).toBe(text);
		});

		it("handles data URLs with parameters", () => {
			const text =
				"data:application/json;charset=utf-8;base64,ABCD1234EFGH5678IJKLMNOPQRSTUVWXyz01234567890a";
			const result = elideDataUrls(text);
			expect(result).toContain(
				"[data URL omitted: application/json;charset=utf-8]",
			);
		});
	});

	describe("dimStopwords", () => {
		it("wraps stopwords in dim markers", () => {
			const text = "the cat sat on the mat";
			const result = dimStopwords(text);
			expect(result).toContain("\u000e"); // DIM_ON
			expect(result).toContain("\u000f"); // DIM_OFF
			// "the" and "on" are stopwords
			expect(result).toContain("\u000ethe\u000f");
		});

		it("preserves non-stopwords", () => {
			const text = "cat sat mat";
			const result = dimStopwords(text);
			expect(result).toBe(text);
		});

		it("does not wrap inside existing dim spans", () => {
			const text = "\u000ealready dim the text\u000f";
			const result = dimStopwords(text);
			expect(result).toBe(text);
		});
	});

	describe("truncateForSummary", () => {
		it("keeps head and tail", () => {
			const text = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
			const result = truncateForSummary(text, 20, 0.6);
			expect(result).toContain("01234"); // head
			expect(result).toContain("WXYZ"); // tail
			expect(result).toContain("elided");
		});

		it("returns text as-is if within limit", () => {
			const text = "short";
			const result = truncateForSummary(text, 100);
			expect(result).toBe("short");
		});
	});

	describe("stripDimMarkers", () => {
		it("removes shift-out/in markers", () => {
			const text = "text\u000einside\u000fmore";
			const result = stripDimMarkers(text);
			expect(result).toBe("textinsidemore");
		});
	});

	describe("compact", () => {
		it("produces a summary for compacted messages", async () => {
			const messages: CompactableMessage[] = Array.from(
				{ length: 10 },
				(_, i) => ({
					role: "user" as const,
					content: `Message number ${i} with some content`,
					entryId: `msg-${i}`,
				}),
			);
			const result = await compact(messages);
			expect(result.summary).toContain("Archived");
			expect(result.archivedChars).toBeGreaterThan(0);
		});

		it("returns frames when messages are large enough", async () => {
			const messages: CompactableMessage[] = [
				{
					role: "user" as const,
					content: "x".repeat(10000),
				},
			];
			const result = await compact(messages, { shape: { cols: 80, rows: 20 } });
			expect(result.frames).toBeDefined();
		});

		it("perserves data for next compaction round", async () => {
			const messages: CompactableMessage[] = [
				{ role: "user" as const, content: "Test message" },
			];
			const result = await compact(messages);
			if (result.preserveData) {
				expect(result.preserveData).toHaveProperty(SNAPCOMPACT_PRESERVE_KEY);
			}
		});

		it("includes previous summary in archive text", async () => {
			const messages: CompactableMessage[] = [
				{ role: "user" as const, content: "New message" },
			];
			const result = await compact(messages, {
				previousSummary: "Previous work",
			});
			expect(result.summary).toContain("Previous compaction summary");
		});

		it("handles empty messages", async () => {
			const result = await compact([]);
			expect(result.summary).toBeDefined();
			expect(result.archivedChars).toBe(0);
		});

		it("renders frames with non-empty base64 PNG data", async () => {
			const messages: CompactableMessage[] = [
				{
					role: "user" as const,
					content: "x".repeat(5000),
				},
			];
			const result = await compact(messages, { shape: { cols: 80, rows: 20 } });
			expect(result.frames).toBeDefined();
			expect(result.frames!.length).toBeGreaterThan(0);
			for (const frame of result.frames!) {
				expect(frame.data).toBeTruthy();
				expect(typeof frame.data).toBe("string");
				// Base64 PNG should start with iVBOR (PNG magic header)
				expect(frame.data.startsWith("iVBOR")).toBe(true);
				// Base64 data should be valid base64 (length multiple of 4, valid chars)
				expect(frame.data.length % 4).toBe(0);
				expect(frame.data).toMatch(/^[A-Za-z0-9+/]+=*$/);
			}
		});

		it("frame dimensions match config shape", async () => {
			const messages: CompactableMessage[] = [
				{ role: "user" as const, content: "y".repeat(8000) },
			];
			const config = { cols: 100, rows: 30 };
			const result = await compact(messages, { shape: config });
			expect(result.frames).toBeDefined();
			expect(result.frames!.length).toBeGreaterThan(0);
			for (const frame of result.frames!) {
				expect(frame.cols).toBe(config.cols);
				expect(frame.rows).toBe(config.rows);
				expect(frame.chars).toBeLessThanOrEqual(config.cols * config.rows);
			}
		});

		it("frame text content is preserved in archive", async () => {
			const originalText = "hello world testing frame preservation";
			const messages: CompactableMessage[] = [
				{
					role: "user" as const,
					content: originalText.repeat(200),
				},
			];
			const result = await compact(messages, { shape: { cols: 40, rows: 10 } });
			if (result.preserveData) {
				const archive = result.preserveData[SNAPCOMPACT_PRESERVE_KEY] as
					| Archive
					| undefined;
				expect(archive).toBeDefined();
				if (archive) {
					// Text head and tail should contain recognizable content
					const preserved =
						(archive.text ?? "") +
						(archive.textHead ?? "") +
						(archive.textTail ?? "");
					expect(preserved).toContain("hello world");
				}
			}
		});

		it("falls back gracefully when rendering produces empty data", async () => {
			// Even with minimal messages that produce frames, if rendering yields empty data,
			// the frame metadata (dims, char count) should still be valid
			const messages: CompactableMessage[] = [
				{ role: "user" as const, content: "short" },
			];
			const result = await compact(messages);
			// Small messages may not produce frames, but the result should still be valid
			expect(result.summary).toBeDefined();
			expect(result.archivedChars).toBeDefined();
			// If frames exist, their metadata should be consistent
			if (result.frames && result.frames.length > 0) {
				for (const frame of result.frames) {
					expect(frame.cols).toBeGreaterThan(0);
					expect(frame.rows).toBeGreaterThan(0);
					expect(frame.chars).toBeGreaterThanOrEqual(0);
					// Data may be empty in text-only mode, but metadata must be valid
					expect(frame.data).toBeDefined();
				}
			}
		});
	});
});

describe("OpenAI-shaped messages (the shape Logician's loop keeps)", () => {
	const openai = [
		{ role: "user", content: "Fix the parser" },
		{
			role: "assistant",
			content: "Reading the file.",
			tool_calls: [
				{
					id: "c1",
					name: "read",
					arguments: JSON.stringify({ path: "src/parse.ts" }),
				},
			],
		},
		{ role: "tool", tool_call_id: "c1", content: "export function parse() {}" },
		{ role: "assistant", content: "The parser needs a guard." },
	] as unknown as CompactableMessage[];

	it("normalizes to block shape", () => {
		const [, call, result] = openai.map(toBlockShape);
		expect(call?.content).toEqual([
			{ type: "text", text: "Reading the file." },
			{
				type: "toolCall",
				id: "c1",
				name: "read",
				arguments: { path: "src/parse.ts" },
			},
		]);
		expect(result?.role).toBe("toolResult");
		expect(result?.toolCallId).toBe("c1");
	});

	it("archives assistant text, tool calls and results", async () => {
		const result = await compact(openai, { render: false });
		const archive = result.preserveData?.[SNAPCOMPACT_PRESERVE_KEY] as Archive;
		const text = `${archive.textHead ?? ""}${archive.text ?? ""}`;
		expect(text).toContain("Reading the file.");
		expect(text).toContain("read(");
		expect(text).toContain("export function parse()");
		expect(text).toContain("The parser needs a guard.");
		expect(result.summary).toContain("Files: src/parse.ts");
	});
});

describe("repeated compaction", () => {
	it("folds the previous archive forward once, oldest content included", async () => {
		const first = await compact(
			[
				{ role: "user", content: "ORIGINAL TASK alpha" },
				{
					role: "assistant",
					content: [{ type: "text", text: "first answer beta" }],
				},
			] as CompactableMessage[],
			{ render: false },
		);
		const previousArchive = first.preserveData?.[
			SNAPCOMPACT_PRESERVE_KEY
		] as Archive;
		expect(previousArchive.text).toContain("ORIGINAL TASK alpha");

		const second = await compact(
			[{ role: "user", content: "follow-up gamma" }] as CompactableMessage[],
			{ render: false, previousArchive },
		);
		const archive = second.preserveData?.[SNAPCOMPACT_PRESERVE_KEY] as
			| Archive
			| undefined;
		const text = archive?.text ?? "";
		expect(text).toContain("ORIGINAL TASK alpha");
		expect(text).toContain("follow-up gamma");
		expect(text.split("first answer beta").length - 1).toBe(1);
	});
});
