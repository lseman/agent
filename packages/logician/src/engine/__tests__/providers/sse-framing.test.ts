import { expect, test } from "bun:test";
import { OpenAIBackend } from "../../providers/backend.ts";
import {
	DEFAULT_MAX_SSE_EVENT_BYTES,
	SseDataDecoder,
} from "../../providers/sse-data-decoder.ts";

test("provider SSE supports optional spaces, multiline data, and all standard line endings", async () => {
	for (const separator of ["\n", "\r\n", "\r"]) {
		const payload = JSON.stringify(
			{ choices: [{ delta: { content: "héllo" }, finish_reason: "stop" }] },
			null,
			2,
		);
		const wire =
			"\uFEFF: keepalive" +
			separator +
			"event: message" +
			separator +
			payload
				.split("\n")
				.map(line => "data:" + line)
				.join(separator) +
			separator +
			separator +
			"data:[DONE]" +
			separator +
			separator;
		const server = Bun.serve({
			port: 0,
			fetch: () =>
				new Response(wire, {
					headers: { "Content-Type": "text/event-stream" },
				}),
		});
		try {
			const backend = new OpenAIBackend({
				baseUrl: `http://127.0.0.1:${server.port}`,
				model: "test",
			});
			let content = "";
			await backend.generate([], {
				callbacks: {
					onDelta: delta => {
						content += delta;
					},
				},
			});
			expect(content).toBe("héllo");
		} finally {
			server.stop(true);
		}
	}
});

test("SSE decoder preserves UTF-8 and CRLF across every byte boundary", () => {
	const wire = new TextEncoder().encode(
		"\uFEFF:comment\r\nevent: message\r\ndata: héllo\r\ndata:world\r\n\r\ndata:next\r\r",
	);
	for (const width of [1, 2, 3, wire.length]) {
		const decoder = new SseDataDecoder();
		const events: string[] = [];
		for (let offset = 0; offset < wire.length; offset += width)
			events.push(...decoder.push(wire.subarray(offset, offset + width)));
		expect(events).toEqual(["héllo\nworld", "next"]);
	}
});

test("SSE data framing preserves spaces and ignores metadata-only events", () => {
	const decoder = new SseDataDecoder();
	expect(
		decoder.push(
			new TextEncoder().encode(
				"event: ping\nid:1\n\ndata:  padded  \ndata\n\n",
			),
		),
	).toEqual([" padded  \n"]);
	expect(decoder.push(new TextEncoder().encode("data:unfinished"))).toEqual([]);
	expect(decoder.push(new TextEncoder().encode("\n"))).toEqual([]);
	expect(decoder.push(new TextEncoder().encode("\n"))).toEqual(["unfinished"]);
});

test("SSE retained-event bounds count bytes, fragmented lines, and multiline data", () => {
	for (const chunks of [
		["data:" + "x".repeat(40)],
		["data:", "x".repeat(16), "x".repeat(16)],
		["data:" + "é".repeat(16)],
		["data:1234567890\n", "data:1234567890\n", "data:1234567890\n"],
	]) {
		const decoder = new SseDataDecoder(32);
		expect(() => {
			for (const chunk of chunks) decoder.push(new TextEncoder().encode(chunk));
		}).toThrow(/retained UTF-8 bytes/);
	}
	const decoder = new SseDataDecoder(32);
	for (let i = 0; i < 100; i++)
		expect(
			decoder.push(new TextEncoder().encode("data:" + "x".repeat(27) + "\n\n")),
		).toEqual(["x".repeat(27)]);
	for (const limit of [0, -1, NaN, Infinity, 1.5])
		expect(() => new SseDataDecoder(limit)).toThrow(RangeError);
});

test("oversized unfinished provider SSE fails explicitly and cancels the body", async () => {
	const closed = Promise.withResolvers<void>();
	const server = Bun.serve({
		port: 0,
		fetch: () =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(
							new TextEncoder().encode(
								"data:" + "x".repeat(DEFAULT_MAX_SSE_EVENT_BYTES),
							),
						);
					},
					cancel() {
						closed.resolve();
					},
				}),
				{ headers: { "Content-Type": "text/event-stream" } },
			),
	});
	try {
		const backend = new OpenAIBackend({
			baseUrl: `http://127.0.0.1:${server.port}`,
			model: "test",
		});
		await expect(backend.generate([])).rejects.toMatchObject({
			category: "client",
			retryable: false,
		});
		await closed.promise;
	} finally {
		server.stop(true);
	}
});
