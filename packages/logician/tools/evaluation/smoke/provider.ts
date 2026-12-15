import type { SmokeScenario } from "./scenarios.ts";

/** Scripted responses exercise the real provider/tool seam, not model reasoning. */
export function startScriptedProvider(scenario: SmokeScenario) {
	let calls = 0;
	const requests: Record<string, unknown>[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async request => {
			const url = new URL(request.url);
			if (request.method !== "POST")
				return Response.json(
					url.pathname.endsWith("models")
						? { data: [{ id: "scripted-harness" }] }
						: { n_ctx: 128000 },
				);
			const payload = (await request.json()) as Record<string, unknown>;
			if (url.pathname.endsWith("tokenize"))
				return Response.json({
					tokens: Array.from(
						{ length: Math.ceil(String(payload.content ?? "").length / 4) },
						() => 1,
					),
				});
			requests.push(payload);
			const step = calls++ - (scenario.emptyReplies ?? 0);
			const actions = scenario.steps[step];
			const toolCalls = actions?.map((action, index) => ({
				id: `step-${calls}-${index}`,
				type: "function",
				function: { name: action.name, arguments: JSON.stringify(action.args) },
			}));
			const content =
				step < 0
					? ""
					: actions
						? null
						: "Completed the requested change and verification.";
			const finish =
				calls === 1 && scenario.truncateFirstResponse
					? "length"
					: actions
						? "tool_calls"
						: "stop";
			const usage = {
				prompt_tokens: 100,
				completion_tokens: 20,
				total_tokens: 120,
			};
			if (payload.stream !== true)
				return Response.json({
					id: `response-${calls}`,
					model: "scripted-harness",
					choices: [
						{
							index: 0,
							message: {
								role: "assistant",
								content,
								...(toolCalls ? { tool_calls: toolCalls } : {}),
							},
							finish_reason: finish,
						},
					],
					usage,
				});
			const chunk = {
				id: `response-${calls}`,
				object: "chat.completion.chunk",
				model: "scripted-harness",
				choices: [
					{
						index: 0,
						delta: {
							role: "assistant",
							content,
							...(toolCalls
								? {
										tool_calls: toolCalls.map((call, index) => ({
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
				id: `response-${calls}`,
				object: "chat.completion.chunk",
				model: "scripted-harness",
				choices: [{ index: 0, delta: {}, finish_reason: finish }],
				usage,
			};
			return new Response(
				`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`,
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}/v1`,
		calls: () => calls,
		requests,
		stop: () => server.stop(true),
	};
}
