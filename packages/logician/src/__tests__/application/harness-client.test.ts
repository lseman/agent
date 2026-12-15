import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, type ExecutionClient } from "../../application/index.ts";
import { runHeadlessExec } from "../../cli/headless/exec.ts";
import { HookBus } from "../../hooks.ts";

for (const mode of ["lazy", "initialized", "headless", "blocked"] as const) {
	test(`public harness composes native lifecycle hooks (${mode})`, async () => {
		const cwd = await mkdtemp(join(tmpdir(), "logician-harness-client-"));
		const requests: Array<{
			messages: Array<{ role: string; content: unknown }>;
		}> = [];
		const executed: unknown[] = [];
		const events: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method !== "POST") return Response.json({ n_ctx: 32768 });
				requests.push(await request.json());
				const delta =
					requests.length === 1
						? {
								tool_calls: [
									{
										index: 0,
										id: "read-one",
										type: "function",
										function: {
											name: "read",
											arguments: '{"path":"original"}',
										},
									},
								],
							}
						: { content: "finished" };
				return new Response(
					`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: requests.length === 1 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`,
					{
						headers: { "Content-Type": "text/event-stream" },
					},
				);
			},
		});
		const hooks = new HookBus();
		hooks.on("beforeAgentStart", () => {
			events.push("start");
			return { systemPrompt: "HOST_PROMPT" };
		});
		hooks.on("beforeToolCall", () => ({ args: { path: "rewritten" } }));
		hooks.on("beforeToolCall", context => {
			expect(context.args.path).toBe("rewritten");
			return mode === "blocked"
				? { content: "HOST_BLOCK", isError: true }
				: undefined;
		});
		hooks.on("afterToolCall", context =>
			context.isError ? undefined : { content: "HOST_RESULT" },
		);
		const agent = createAgent({
			cwd,
			baseUrl: server.url.toString(),
			model: "fixture",
			systemPrompt: "base",
			executionProfile: "minimal",
			runtimeHooksEnabled: false,
			repositoryMap: { enabled: false },
			lsp: { enabled: false },
			todoEnabled: false,
			ttsr: { builtinRules: false, judge: false },
			hooks: hooks.toHooks(),
			tools: [
				{
					name: "read",
					description: "Fixture read",
					readOnly: true,
					parameters: {
						type: "object",
						properties: { path: { type: "string" } },
					},
					execute: async args => {
						executed.push(args);
						return "original result";
					},
				},
			],
		});
		const notifications: number[] = [];
		const off = agent.events.subscribe(event =>
			notifications.push(event.sequence),
		);
		try {
			expect(requests).toHaveLength(0);
			if (mode === "initialized")
				await Promise.all([agent.init(), agent.init()]);
			if (mode === "headless") {
				const client: ExecutionClient = agent;
				let output = "";
				const result = await runHeadlessExec(client, {
					prompt: "work",
					cwd,
					jsonl: true,
					stdout: {
						write: chunk => {
							output += String(chunk);
							return true;
						},
					},
					stderr: { write: () => true },
				});
				expect(result).toBe(0);
				expect(output).toContain('"type":"done"');
			} else await agent.sendMessage("work");
			expect(requests).toHaveLength(2);
			expect(events).toEqual(["start"]);
			expect(requests[0]?.messages).toContainEqual({
				role: "system",
				content: "HOST_PROMPT",
			});
			for (const request of requests) {
				expect(request.messages).toContainEqual({
					role: "system",
					content: "HOST_PROMPT",
				});
			}
			expect(executed).toEqual(
				mode === "blocked" ? [] : [{ path: "rewritten" }],
			);
			expect(JSON.stringify(requests[1]?.messages)).toContain(
				mode === "blocked" ? "HOST_BLOCK" : "HOST_RESULT",
			);
			const replayed: number[] = [];
			const cursor = agent.events.latestSequence;
			const recent = agent.events.snapshot({ limit: 2 });
			const replayOff = agent.events.subscribe(
				notification => replayed.push(notification.sequence),
				{
					replay: { afterId: Math.max(0, cursor - 2) },
				},
			);
			expect(replayed).toEqual(
				recent.map(notification => notification.sequence),
			);
			replayOff();
			expect(notifications.length).toBeGreaterThan(0);
			expect(notifications).toEqual([...notifications].sort((a, b) => a - b));
			const stopping = agent.stop();
			expect(agent.stop()).toBe(stopping);
			await stopping;
			await expect(agent.sendMessage("late")).rejects.toThrow(
				"stopped accepting",
			);
		} finally {
			off();
			await agent.stop();
			server.stop(true);
			await rm(cwd, { recursive: true, force: true });
		}
	});
}

test("public cancellation aborts a host hook and permits a fresh submission", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "logician-harness-cancel-"));
	const entered = Promise.withResolvers<AbortSignal>();
	let requests = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			if (request.method !== "POST") return Response.json({ n_ctx: 32768 });
			requests++;
			return new Response(
				`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "fresh" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
				{
					headers: { "Content-Type": "text/event-stream" },
				},
			);
		},
	});
	const hooks = new HookBus();
	const detach = hooks.on("beforeProviderRequest", async (_context, signal) => {
		if (!signal) throw new Error("Host hook requires a cancellation signal");
		entered.resolve(signal);
		await new Promise<void>(resolve =>
			signal.addEventListener("abort", () => resolve(), { once: true }),
		);
		return undefined;
	});
	const agent = createAgent({
		cwd,
		baseUrl: server.url.toString(),
		model: "fixture",
		systemPrompt: "fixture",
		executionProfile: "minimal",
		runtimeHooksEnabled: false,
		repositoryMap: { enabled: false },
		lsp: { enabled: false },
		todoEnabled: false,
		ttsr: { builtinRules: false, judge: false },
		hooks: hooks.toHooks(),
	});
	try {
		const pending = agent.sendMessage("cancel this");
		const signal = await entered.promise;
		await agent.cancel();
		await pending;
		expect(signal.aborted).toBe(true);
		expect(requests).toBe(0);
		expect(agent.isActive()).toBe(false);
		detach();
		await agent.sendMessage("fresh");
		expect(requests).toBe(1);
		expect(
			agent.getMessages().some(message => message.content === "fresh"),
		).toBe(true);
	} finally {
		detach();
		await agent.stop();
		server.stop(true);
		await rm(cwd, { recursive: true, force: true });
	}
});
