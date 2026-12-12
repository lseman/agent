import { expect, test } from "bun:test";
import type {
	AgentEvent,
	AgentHooks,
	AgentMessage,
	Message,
} from "../../contracts/messages.ts";
import { runAgentLoop } from "../../execution/agent-loop.ts";
import { OutputGuard } from "../../guards/output-guard.ts";
import { BackendError, OpenAIBackend } from "../../providers/backend.ts";
import { FakeBackend, textResponse } from "../fake-backend.ts";

for (const hook of [
	"beforeAgentStart",
	"getToolChoice",
	"transformContext",
	"prepareNextTurn",
	"getSteeringMessages",
	"getFollowUpMessages",
	"shouldStopAfterTurn",
	"beforeProviderRequest",
	"beforeProviderPayload",
	"afterProviderResponse",
	"beforeCompact",
] as const) {
	test(`cancelling an uncooperative ${hook} finishes without an extra provider request`, async () => {
		const entered = Promise.withResolvers<AbortSignal | undefined>();
		const release = Promise.withResolvers<void>();
		const controller = new AbortController();
		let dispatched = 0;
		let toolCalls = 0;
		const backend = new FakeBackend([
			async (_messages, options) => {
				if (hook === "beforeCompact")
					throw new BackendError({ category: "context_full", message: "full" });
				await options.transformPayload?.({ model: "fake", stream: true });
				dispatched++;
				return hook === "afterProviderResponse"
					? {
							content: "tool pending",
							toolCalls: [{ id: "pending", name: "noop", arguments: "{}" }],
							stopReason: "stop",
						}
					: textResponse("done");
			},
		]);
		const late: AgentMessage = { role: "user", content: "late injection" };
		const wait = async (signal?: AbortSignal) => {
			entered.resolve(signal);
			await release.promise;
		};
		const expectedCalls = [
			"beforeAgentStart",
			"getToolChoice",
			"transformContext",
			"getSteeringMessages",
			"beforeProviderRequest",
		].includes(hook)
			? 0
			: 1;
		const hooks: AgentHooks = {};
		switch (hook) {
			case "getToolChoice":
				hooks.getToolChoice = async (_ctx, signal) => {
					await wait(signal);
					return { hard: true, toolChoice: "required" };
				};
				break;
			case "shouldStopAfterTurn":
				hooks.shouldStopAfterTurn = async (_ctx, signal) => {
					await wait(signal);
					return true;
				};
				break;
			case "getSteeringMessages":
			case "getFollowUpMessages":
				hooks[hook] = async (_ctx, signal) => {
					await wait(signal);
					return [late];
				};
				break;
			case "beforeProviderRequest":
				hooks.beforeProviderRequest = async (_ctx, signal) => {
					await wait(signal);
					return { headers: { "x-late": "ignored" } };
				};
				break;
			case "beforeProviderPayload":
				hooks.beforeProviderPayload = async ({ payload }, signal) => {
					await wait(signal);
					return { payload: { ...payload, late: true } };
				};
				break;
			case "afterProviderResponse":
				hooks.afterProviderResponse = async (_ctx, signal) => {
					await wait(signal);
				};
				break;
			case "beforeCompact":
				hooks.beforeCompact = async (_ctx, signal) => {
					await wait(signal);
					return { summary: "late summary" };
				};
				break;
			default:
				hooks[hook] = async (_ctx, signal) => {
					await wait(signal);
					return { messages: [late], compacted: true };
				};
		}

		const events: AgentEvent[] = [];
		const running = runAgentLoop(
			{
				messages: [],
				tools: [
					{
						name: "noop",
						description: "test",
						parameters: { type: "object", properties: {} },
						execute: async () => {
							toolCalls++;
							return "unexpected";
						},
					},
				],
			},
			[{ role: "user", content: "hello" }],
			{
				model: "fake",
				backend,
				executionProfile: "minimal",
				signal: controller.signal,
				hooks,
				outputGuard: new OutputGuard({ retryBaseDelayMs: 0 }),
			},
			event => {
				events.push(event);
			},
		);
		try {
			const supplied = await entered.promise;
			controller.abort("test cancellation");
			const messages = await running;
			expect(toolCalls).toBe(0);
			if (hook === "beforeProviderPayload" || hook === "beforeCompact")
				expect(dispatched).toBe(0);
			expect(supplied?.aborted).toBe(true);
			expect(backend.calls).toBe(expectedCalls);
			expect(
				events
					.filter(event => event.type === "agent_end")
					.map(event => event.status),
			).toEqual(["cancelled"]);
			release.resolve();
			await Promise.resolve();
			expect(messages.some(message => message.content === late.content)).toBe(
				false,
			);
			expect(backend.calls).toBe(expectedCalls);
		} finally {
			release.resolve();
			controller.abort();
			await running;
		}
	}, 2000);
}

test("cancelling a payload hook prevents HTTP dispatch through the real backend", async () => {
	let requests = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => {
			requests++;
			return new Response("unexpected", { status: 500 });
		},
	});
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const controller = new AbortController();
	const events: AgentEvent[] = [];
	const running = runAgentLoop(
		{ messages: [], tools: [] },
		[{ role: "user", content: "hello" }],
		{
			backend: new OpenAIBackend({
				baseUrl: server.url.toString(),
				model: "fake",
			}),
			model: "fake",
			executionProfile: "minimal",
			signal: controller.signal,
			hooks: {
				beforeProviderPayload: async ({ payload }, signal) => {
					expect(payload.stream).toBe(true);
					expect(signal).toBeInstanceOf(AbortSignal);
					entered.resolve();
					await release.promise;
					return { payload: { ...payload, late: true } };
				},
			},
		},
		event => {
			events.push(event);
		},
	);
	try {
		await entered.promise;
		controller.abort("cancel before HTTP dispatch");
		await running;
		expect(
			events
				.filter(event => event.type === "agent_end")
				.map(event => event.status),
		).toEqual(["cancelled"]);
		expect(requests).toBe(0);
		release.resolve();
		await Bun.sleep(10);
		expect(requests).toBe(0);
	} finally {
		release.resolve();
		controller.abort();
		await running;
		await server.stop(true);
	}
}, 2000);

for (const settlement of ["resolve", "reject"] as const) {
	test(`cancelled configuration refresh discards a late ${settlement}`, async () => {
		const entered = Promise.withResolvers<AbortSignal | undefined>();
		const release = Promise.withResolvers<void>();
		const controller = new AbortController();
		const backend = new FakeBackend([() => textResponse("first response")]);
		const replacementBackend = new FakeBackend([
			() => textResponse("unexpected"),
		]);
		const events: AgentEvent[] = [];
		let preparations = 0;
		let canonical: Message[] = [];
		const running = runAgentLoop(
			{ systemPrompt: "original", messages: [], tools: [] },
			[{ role: "user", content: "hello" }],
			{
				model: "fake",
				backend,
				signal: controller.signal,
				executionProfile: "minimal",
				hooks: {
					prepareNextTurn: () => {
						preparations++;
					},
				},
				onContextUpdated: messages => {
					canonical = messages;
				},
				refreshNextTurnConfig: async signal => {
					entered.resolve(signal);
					await release.promise;
					if (settlement === "reject") throw new Error("late refresh failure");
					return {
						backend: replacementBackend,
						systemPrompt: "late replacement",
					};
				},
			},
			event => {
				events.push(event);
			},
		);
		try {
			const signal = await entered.promise;
			controller.abort("refresh interrupted");
			await running;
			expect(signal?.aborted).toBe(true);
			expect(
				events
					.filter(event => event.type === "agent_end")
					.map(event => event.status),
			).toEqual(["cancelled"]);
			release.resolve();
			await Bun.sleep(0);
			expect(
				canonical.find(message => message.role === "system")?.content,
			).toBe("original");
			expect(preparations).toBe(0);
			expect(backend.calls).toBe(1);
			expect(replacementBackend.calls).toBe(0);
		} finally {
			release.resolve();
			controller.abort();
			await running;
		}
	}, 2000);
}

test("cancelling an uncooperative provider finishes before late output", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const controller = new AbortController();
	const events: AgentEvent[] = [];
	const backend = new FakeBackend([
		async (_messages, options) => {
			entered.resolve();
			await release.promise;
			options.callbacks?.onDelta?.("late provider text");
			options.callbacks?.onSnapshot?.({
				content: "late provider text",
				reasoning: "",
				toolCalls: [],
			});
			return textResponse("late provider text");
		},
	]);
	const running = runAgentLoop(
		{ messages: [], tools: [] },
		[{ role: "user", content: "hello" }],
		{
			model: "fake",
			backend,
			signal: controller.signal,
			executionProfile: "minimal",
		},
		event => {
			events.push(event);
		},
	);
	try {
		await entered.promise;
		controller.abort("cancel provider");
		const finished = await Promise.race([
			running.then(messages => ({ messages })),
			Bun.sleep(100).then(() => null),
		]);
		expect(finished).not.toBeNull();
		const count = events.length;
		release.resolve();
		await Bun.sleep(0);
		expect(events.length).toBe(count);
		expect(
			finished?.messages.some(
				message => message.content === "late provider text",
			),
		).toBe(false);
		expect(
			events
				.filter(event => event.type === "agent_end")
				.map(event => event.status),
		).toEqual(["cancelled"]);
	} finally {
		release.resolve();
		await running;
	}
});

test("settled provider callbacks cannot publish into a later turn", async () => {
	let late: (() => void) | undefined;
	const backend = new FakeBackend([
		async (_messages, options) => {
			late = () => {
				options.callbacks?.onTextStart?.();
				options.callbacks?.onThinking?.("late reasoning");
				options.callbacks?.onDelta?.("late text");
				options.callbacks?.onToolCallStart?.("late", "noop", "{}");
				options.callbacks?.onToolCallDelta?.("late", "{}");
				options.callbacks?.onToolCallIdUpdate?.("late", "changed");
				options.callbacks?.onSnapshot?.({
					content: "late text",
					reasoning: "late reasoning",
					toolCalls: [],
				});
				options.callbacks?.onTextEnd?.();
			};
			options.callbacks?.onDelta?.("accepted text");
			return textResponse("accepted text");
		},
	]);
	const events: AgentEvent[] = [];
	const messages = await runAgentLoop(
		{ messages: [], tools: [] },
		[{ role: "user", content: "hello" }],
		{
			model: "fake",
			backend,
			executionProfile: "minimal",
		},
		event => {
			events.push(event);
		},
	);
	expect(late).toBeDefined();
	expect(
		events.some(
			event => event.type === "text_delta" && event.delta === "accepted text",
		),
	).toBe(true);
	const count = events.length;
	late?.();
	await Bun.sleep(0);
	expect(events.length).toBe(count);
	expect(messages.some(message => message.content === "accepted text")).toBe(
		true,
	);
	expect(messages.some(message => message.content === "late text")).toBe(false);
});

test("host streaming failure releases an uncooperative provider without retry", async () => {
	const release = Promise.withResolvers<void>();
	const failure = new Error("host cannot deliver text");
	const backend = new FakeBackend([
		async (_messages, options) => {
			options.callbacks?.onDelta?.("trigger failure");
			await release.promise;
			return textResponse("late response");
		},
	]);
	const running = runAgentLoop(
		{ messages: [], tools: [] },
		[{ role: "user", content: "hello" }],
		{
			model: "fake",
			backend,
			executionProfile: "minimal",
			outputGuard: new OutputGuard({ retryBaseDelayMs: 0 }),
		},
		event => {
			if (event.type === "text_delta") throw failure;
		},
	);
	try {
		const outcome = await Promise.race([
			running.then(
				() => ({ error: undefined }),
				error => ({ error }),
			),
			Bun.sleep(100).then(() => null),
		]);
		expect(outcome).not.toBeNull();
		expect(outcome?.error).toBe(failure);
		expect(backend.calls).toBe(1);
	} finally {
		release.resolve();
		await running.catch(() => {});
	}
});
