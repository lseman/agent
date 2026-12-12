import { expect, test } from "bun:test";
import { AgentSession } from "../../agent/agent-session.ts";
import type { AgentEvent, Tool } from "../../contracts/messages.ts";
import { STEERED_TOOL_RESULT } from "../../execution/tools/types.ts";
import { OpenAIBackend } from "../../providers/backend.ts";

test("HTTP session steering preserves tool pairing and one-at-a-time queue delivery", async () => {
	const requests: Array<Array<Record<string, unknown>>> = [];
	const calls = [0, 1, 2, 3].map(index => ({
		id: `work-${index}`,
		type: "function",
		function: { name: "work", arguments: JSON.stringify({ index }) },
	}));
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (!new URL(request.url).pathname.endsWith("chat/completions"))
				return Response.json({ tokens: [1], n_ctx: 128000 });
			const payload = (await request.json()) as {
				messages: Array<Record<string, unknown>>;
			};
			requests.push(payload.messages);
			const first = requests.length === 1;
			const chunk = {
				id: "steer-http",
				model: "steer-http",
				choices: [
					{
						index: 0,
						delta: {
							role: "assistant",
							content: first ? "Starting work" : "Following instructions",
							...(first
								? {
										tool_calls: calls.map((call, index) => ({
											...call,
											index,
										})),
									}
								: {}),
						},
						finish_reason: null,
					},
				],
			};
			const end = {
				id: "steer-http",
				choices: [
					{ index: 0, delta: {}, finish_reason: first ? "tool_calls" : "stop" },
				],
			};
			return new Response(
				`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`,
				{
					headers: { "Content-Type": "text/event-stream" },
				},
			);
		},
	});
	const executed: number[] = [];
	const events: AgentEvent[] = [];
	const tool: Tool = {
		name: "work",
		description: "Record execution",
		parameters: {
			type: "object",
			properties: { index: { type: "number" } },
			required: ["index"],
		},
		execute: async args => {
			executed.push(Number(args.index));
			session.steerQueue("Change direction");
			session.steerQueue("Then explain the result");
			return "original call finished";
		},
	};
	const baseUrl = `http://127.0.0.1:${server.port}`;
	const session = new AgentSession({
		backend: new OpenAIBackend({ baseUrl, model: "steer-http" }),
		maxIterations: 5,
		config: {
			baseUrl,
			model: "steer-http",
			systemPrompt: "test",
			executionProfile: "minimal",
			tools: [tool],
			toolExecution: "sequential",
			runtimeHooksEnabled: false,
			proactiveCompactionEnabled: false,
			continuationEnabled: false,
		},
	});
	const unsubscribe = session.observe({
		event: event => {
			events.push(event);
		},
	});
	try {
		await session.prompt("Do the original work");
		expect(executed).toEqual([0]);
		expect(requests).toHaveLength(3);
		const second = requests[1] ?? [];
		const results = second.filter(message => message.role === "tool");
		expect(results.map(message => message.tool_call_id)).toEqual(
			calls.map(call => call.id),
		);
		expect(results.map(message => message.content)).toEqual([
			"original call finished",
			...Array(3).fill(STEERED_TOOL_RESULT),
		]);
		expect(second.at(-1)?.content).toBe("Change direction");
		expect(
			second.some(message => message.content === "Then explain the result"),
		).toBe(false);
		expect(requests[2]?.at(-1)?.content).toBe("Then explain the result");
		expect(
			session.messages.filter(
				message => message.content === "Change direction",
			),
		).toHaveLength(1);
		expect(session.phase).toBe("idle");
		expect(
			events.some(
				event => event.type === "agent_end" && event.status === "completed",
			),
		).toBe(true);
	} finally {
		unsubscribe();
		server.stop(true);
	}
}, 10000);
