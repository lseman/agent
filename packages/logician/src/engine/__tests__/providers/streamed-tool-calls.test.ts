import { expect, test } from "bun:test";
import type { ToolCall } from "../../contracts/messages.ts";
import { OpenAIBackend } from "../../providers/backend.ts";

async function withProvider(
	chunks: unknown[],
	run: (backend: OpenAIBackend) => Promise<void>,
) {
	const server = Bun.serve({
		port: 0,
		fetch: () =>
			new Response(
				chunks
					.map(
						chunk =>
							`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [chunk] } }] })}\n\n`,
					)
					.join("") + "data: [DONE]\n\n",
				{ headers: { "Content-Type": "text/event-stream" } },
			),
	});
	try {
		await run(
			new OpenAIBackend({
				baseUrl: `http://127.0.0.1:${server.port}`,
				model: "test",
			}),
		);
	} finally {
		server.stop(true);
	}
}

test("sparse out-of-order provider indexes retain stable IDs and ordered snapshots", async () => {
	const large = 2_147_483_647;
	await withProvider(
		[
			{ index: large, function: { name: "later", arguments: "{" } },
			{ index: 2, function: { name: "first", arguments: "{}" } },
			{ index: large, function: { arguments: "}" } },
		],
		async backend => {
			const starts: string[] = [];
			const snapshots: ToolCall[][] = [];
			const result = await backend.generate([], {
				callbacks: {
					onToolCallStart: id => starts.push(id),
					onSnapshot: snapshot => snapshots.push(snapshot.toolCalls),
				},
			});
			expect(starts).toEqual([`tool_${large}`, "tool_2"]);
			expect(result.toolCalls).toEqual([
				{ id: "tool_2", name: "first", arguments: "{}" },
				{ id: `tool_${large}`, name: "later", arguments: "{}" },
			]);
			expect(snapshots.at(-1)).toEqual(result.toolCalls);
			expect(snapshots[0]?.[0]?.arguments).toBe("{");
		},
	);
});

test("invalid dynamic tool indexes reject instead of mutating array properties or dropping calls", async () => {
	for (const index of [
		-1,
		1.5,
		"0",
		"__proto__",
		"constructor",
		null,
		undefined,
		Number.MAX_SAFE_INTEGER + 1,
	]) {
		await withProvider(
			[{ index, function: { name: "noop", arguments: "{}" } }],
			async backend => {
				await expect(backend.generate([])).rejects.toMatchObject({
					category: "client",
					retryable: false,
				});
			},
		);
	}
	expect(Object.hasOwn(Array.prototype, "arguments")).toBe(false);
});
