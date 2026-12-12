import { expect, test } from "bun:test";
import { readRpcResponse } from "../../../features/mcp/rpc-response.ts";

function stream(text: string, close = true) {
	let cancelled = false;
	const response = new Response(
		new ReadableStream({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(text));
				if (close) controller.close();
			},
			cancel() {
				cancelled = true;
			},
		}),
		{ headers: { "Content-Type": "text/event-stream" } },
	);
	return { response, cancelled: () => cancelled };
}

test("SSE handles multiline JSON, ignores unrelated IDs, and releases an open response stream", async () => {
	const fixture = stream(
		'data: {"id":99,"result":{}}\n\ndata: {"id":7,\ndata: "result":{"ok":true}}\n\n',
		false,
	);
	expect(
		await readRpcResponse(fixture.response, 7, new AbortController().signal),
	).toEqual({ id: 7, result: { ok: true } });
	expect(fixture.cancelled()).toBe(true);
});

test("SSE cancellation cancels an otherwise stalled body", async () => {
	const fixture = stream(": keepalive\n\n", false);
	const controller = new AbortController();
	const reading = readRpcResponse(fixture.response, 7, controller.signal).then(
		value => value,
		error => error,
	);
	controller.abort(new Error("paused"));
	expect((await reading).message).toBe("paused");
	expect(fixture.cancelled()).toBe(true);
});

test("SSE bounds large complete events and rejects missing matching responses", async () => {
	const oversized = stream(
		`data: ${JSON.stringify({ id: 7, result: { text: "x".repeat(8 * 1024 * 1024) } })}\n\n`,
	);
	await expect(
		readRpcResponse(oversized.response, 7, new AbortController().signal),
	).rejects.toThrow("8 MiB");
	const missing = stream('data: {"id":99,"result":{}}\n\n');
	await expect(
		readRpcResponse(missing.response, 7, new AbortController().signal),
	).rejects.toThrow("without a response");
});

test("JSON replies must match the requested ID", async () => {
	await expect(
		readRpcResponse(
			Response.json({ id: 8, result: {} }),
			7,
			new AbortController().signal,
		),
	).rejects.toThrow("did not match");
});
