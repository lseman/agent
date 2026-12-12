import { expect, test } from "bun:test";
import { OpenAIBackend, type RegisteredTool } from "../../engine/index.ts";
import { createReasoningExtension } from "../../features/reasoning/extension.ts";

test("optional reasoning validates before inference and runs the selected strategy", async () => {
	let requests = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async request => {
			const payload = (await request.json()) as {
				messages: Array<{ content: string }>;
			};
			expect(payload.messages.at(-1)?.content).toContain(
				"What is six times seven?",
			);
			requests++;
			return new Response(
				`data: ${JSON.stringify({ choices: [{ delta: { content: "Computed the product.\nFinal answer: 42" }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		},
	});
	const tools: RegisteredTool[] = [];
	createReasoningExtension({
		backend: new OpenAIBackend({
			baseUrl: server.url.toString(),
			model: "reasoning-fixture",
		}),
		strategy: "in_context_cot",
		config: { exemplars: "Q: 2+2\nA: 4" },
	})({
		registerTool: tool => {
			tools.push(tool);
		},
	});
	const tool = tools[0];
	const ctx = {
		cwd: "/workspace",
		sessionId: "test",
		toolCall: { id: "test", name: "reason", arguments: "{}" },
	};
	try {
		expect(requests).toBe(0);
		expect((await tool.execute("test", {}, ctx)).isError).toBe(true);
		expect(
			(await tool.execute("test", { query: "test", strategy: "missing" }, ctx))
				.isError,
		).toBe(true);
		expect(requests).toBe(0);
		const result = await tool.execute(
			"test",
			{ query: "What is six times seven?" },
			ctx,
		);
		expect(JSON.parse(result.content).answer).toBe("42");
		expect(requests).toBe(1);
		const controller = new AbortController();
		controller.abort(new Error("reasoning cancelled"));
		await expect(
			tool.execute(
				"test",
				{ query: "unused" },
				{ ...ctx, signal: controller.signal },
			),
		).rejects.toThrow("reasoning cancelled");
		expect(requests).toBe(1);
	} finally {
		server.stop(true);
	}
});

test("cancelling optional reasoning aborts an active provider request", async () => {
	const reachedProvider = Promise.withResolvers<void>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => {
			return new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(
							new TextEncoder().encode(
								`data: ${JSON.stringify({ choices: [{ delta: { content: "Started" }, finish_reason: null }] })}\n\n`,
							),
						);
					},
				}),
				{
					headers: { "Content-Type": "text/event-stream" },
				},
			);
		},
	});
	const tools: RegisteredTool[] = [];
	const backend = new OpenAIBackend({
		baseUrl: server.url.toString(),
		model: "reasoning-fixture",
	});
	const generate = backend.generate.bind(backend);
	backend.generate = (messages, options) =>
		generate(messages, {
			...options,
			callbacks: { onDelta: () => reachedProvider.resolve() },
		});
	createReasoningExtension({
		backend,
		strategy: "in_context_cot",
		config: { exemplars: "Q: 2+2\nA: 4" },
	})({
		registerTool: tool => {
			tools.push(tool);
		},
	});
	const controller = new AbortController();
	try {
		const call = tools[0].execute(
			"cancel",
			{ query: "Wait for cancellation" },
			{
				cwd: "/workspace",
				sessionId: "test",
				signal: controller.signal,
				toolCall: { id: "cancel", name: "reason", arguments: "{}" },
			},
		);
		const rejected = call.then(
			() => false,
			() => true,
		);
		await reachedProvider.promise;
		controller.abort(new Error("cancel active reasoning"));
		expect(await rejected).toBe(true);
	} finally {
		controller.abort();
		server.stop(true);
	}
});
