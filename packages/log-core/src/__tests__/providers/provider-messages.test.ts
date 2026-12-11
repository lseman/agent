import { expect, test } from "bun:test";
import type { AgentMessage } from "../../contracts/messages.ts";
import { SNAPCOMPACT_PRESERVE_KEY } from "../../contracts/messages.ts";
import { convertToChatFormat, convertToLlm } from "../../providers/messages.ts";

test("text-only Snapcompact replay includes the archived middle when rendering is unavailable", () => {
	const messages: AgentMessage[] = [
		{
			role: "compactionSummary",
			content: "archive",
			tokensBefore: 100,
			timestamp: 0,
			snapcompact: {
				[SNAPCOMPACT_PRESERVE_KEY]: {
					frames: [{ data: "", cols: 10, rows: 10, chars: 100 }],
					textHead: "HEAD",
					textTail: "TAIL",
					text: "HEAD MIDDLE_EVIDENCE TAIL",
				},
			},
		},
	];
	const replay = convertToLlm(messages);
	expect(replay[0]?.content).toContain("MIDDLE_EVIDENCE");
	expect(replay[0]?.images).toBeUndefined();
});

test("a partial render falls back to the complete retained archive", () => {
	const replay = convertToLlm([
		{
			role: "compactionSummary",
			content: "archive",
			tokensBefore: 100,
			timestamp: 0,
			snapcompact: {
				[SNAPCOMPACT_PRESERVE_KEY]: {
					frames: [
						{ data: "png", cols: 10, rows: 10, chars: 100 },
						{ data: "", cols: 10, rows: 10, chars: 100 },
					],
					textHead: "HEAD",
					textTail: "TAIL",
					text: "HEAD FIRST_PAGE MISSING_PAGE TAIL",
				},
			},
		},
	]);
	expect(replay[0]?.content).toContain("MISSING_PAGE");
	expect(replay[0]?.content).toContain("FIRST_PAGE");
	expect(replay[0]?.images).toBeUndefined();
});

test("convertToLlm attaches snapcompact frames as images on the compaction summary message", () => {
	const messages: AgentMessage[] = [
		{
			role: "compactionSummary",
			content: "Archived 1,234 chars. Rendered onto 2 frames.",
			tokensBefore: 100,
			timestamp: 0,
			snapcompact: {
				[SNAPCOMPACT_PRESERVE_KEY]: {
					frames: [
						{ data: "aGVsbG8=", cols: 140, rows: 50, chars: 10 },
						{ data: "d29ybGQ=", cols: 140, rows: 50, chars: 10 },
						// Frame with no rendered data (render disabled/failed) must be dropped.
						{ data: "", cols: 140, rows: 50, chars: 0 },
					],
					totalChars: 1234,
					truncatedChars: 0,
				},
			},
		},
	];

	const [converted] = convertToLlm(messages);
	expect(converted?.role).toBe("user");
	expect(converted?.images).toEqual([
		{ data: "aGVsbG8=", mimeType: "image/png" },
		{ data: "d29ybGQ=", mimeType: "image/png" },
	]);
	expect(String(converted?.content)).toContain(
		"Archived 1,234 chars. Rendered onto 2 frames.",
	);
	expect(String(converted?.content)).toContain("archived conversation history");

	const [chatMessage] = convertToChatFormat(converted ? [converted] : []);
	expect(Array.isArray(chatMessage?.content)).toBe(true);
	const parts = chatMessage?.content as Array<Record<string, unknown>>;
	expect(parts[0]?.type).toBe("text");
	expect(parts[1]).toEqual({
		type: "image_url",
		image_url: { url: "data:image/png;base64,aGVsbG8=" },
	});
	expect(parts[2]).toEqual({
		type: "image_url",
		image_url: { url: "data:image/png;base64,d29ybGQ=" },
	});
	expect(parts.length).toBe(3);
});

test("convertToLlm omits images and the frames note when no frames are present", () => {
	const messages: AgentMessage[] = [
		{
			role: "compactionSummary",
			content: "No prior history.",
			tokensBefore: 0,
			timestamp: 0,
		},
	];

	const [converted] = convertToLlm(messages);
	expect(converted?.images).toBeUndefined();
	expect(String(converted?.content)).not.toContain(
		"archived conversation history",
	);

	const [chatMessage] = convertToChatFormat(converted ? [converted] : []);
	expect(typeof chatMessage?.content).toBe("string");
});
