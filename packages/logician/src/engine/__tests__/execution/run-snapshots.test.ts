import { expect, test } from "bun:test";
import type { Message, Tool } from "../../contracts/messages.ts";
import {
	type RunAgentLoopConfig,
	runAgentLoop,
} from "../../execution/agent-loop.ts";
import { OutputGuard } from "../../guards/output-guard.ts";
import { HookBus } from "../../hooks/bus.ts";
import { BackendError } from "../../providers/backend.ts";
import { FakeBackend, textResponse } from "../fake-backend.ts";

const tool: Tool = {
	name: "noop",
	description: "Test tool",
	parameters: { type: "object", properties: {} },
	execute: async () => "ok",
};

function config(backend: FakeBackend): RunAgentLoopConfig {
	return {
		baseUrl: "http://fake",
		model: "fake",
		systemPrompt: "original",
		executionProfile: "minimal",
		tools: [tool],
		backend,
		maxIterations: 3,
	} as unknown as RunAgentLoopConfig;
}

const prompts: Message[] = [{ role: "user", content: "hello" }];

test("direct harness callers can cancel context-full compaction with a native hook", async () => {
	const backend = new FakeBackend([
		() => {
			throw new BackendError({ category: "context_full", message: "full" });
		},
	]);
	const options = config(backend);
	const signal = new AbortController().signal;
	options.signal = signal;
	options.outputGuard = new OutputGuard({ retryBaseDelayMs: 0 });
	let checks = 0;
	options.hooks = {
		beforeCompact: (_context, suppliedSignal) => {
			checks++;
			expect(suppliedSignal).toBeInstanceOf(AbortSignal);
			expect(suppliedSignal?.aborted).toBe(signal.aborted);
			return { cancel: true };
		},
	};
	await runAgentLoop(
		{ messages: [], tools: [tool] },
		prompts,
		options,
		() => {},
	);
	expect(checks).toBe(1);
	expect(backend.calls).toBe(1);
});

test("compaction during preparation preserves the system prompt on the next request", async () => {
	const backend = new FakeBackend([
		() => ({
			content: "working",
			toolCalls: [{ id: "compact", name: "noop", arguments: "{}" }],
			stopReason: "stop",
		}),
		messages => {
			expect(messages[0]?.role).toBe("system");
			expect(messages[0]?.content).toBe("run instructions");
			return textResponse("done");
		},
	]);
	const options = config(backend);
	options.hooks = {
		prepareNextTurn: ({ iteration, messages }) =>
			iteration === 1
				? {
						compacted: true,
						messages: messages.filter(message => message.role !== "system"),
					}
				: undefined,
	};
	await runAgentLoop(
		{ systemPrompt: "run instructions", messages: [], tools: [tool] },
		prompts,
		options,
		() => {},
	);
	expect(backend.calls).toBe(2);
});

test("hard tool choices reach the provider and expire at the next turn", async () => {
	const backend = new FakeBackend([
		(_messages, options) => {
			expect(options.toolChoice).toBe("noop");
			return {
				content: "working",
				toolCalls: [{ id: "forced", name: "noop", arguments: "{}" }],
				stopReason: "stop",
			};
		},
		(_messages, options) => {
			expect(options.toolChoice).toBeUndefined();
			return textResponse("done");
		},
	]);
	const options = config(backend);
	options.hooks = {
		getToolChoice: ({ iteration }) =>
			iteration === 1 ? { hard: true, toolChoice: "noop" } : undefined,
	};
	await runAgentLoop(
		{ messages: [], tools: [tool] },
		prompts,
		options,
		() => {},
	);
	expect(backend.calls).toBe(2);
});

test("soft tool requirements remind once and escalate a premature text answer", async () => {
	const backend = new FakeBackend([
		(messages, options) => {
			expect(options.toolChoice).toBeUndefined();
			expect(
				messages.some(
					message => message.content === "Call noop before yielding.",
				),
			).toBe(true);
			return textResponse("premature answer");
		},
		(messages, options) => {
			expect(options.toolChoice).toBe("noop");
			expect(
				messages.filter(
					message => message.content === "Call noop before yielding.",
				),
			).toHaveLength(1);
			return {
				content: "working",
				toolCalls: [{ id: "soft", name: "noop", arguments: "{}" }],
				stopReason: "stop",
			};
		},
		(_messages, options) => {
			expect(options.toolChoice).toBeUndefined();
			return textResponse("done");
		},
	]);
	const options = config(backend);
	options.hooks = {
		getToolChoice: ({ iteration }) =>
			iteration === 1
				? {
						soft: true,
						id: "required-noop",
						toolName: "noop",
						reminder: [{ role: "user", content: "Call noop before yielding." }],
					}
				: undefined,
	};
	const result = await runAgentLoop(
		{ messages: [], tools: [tool] },
		prompts,
		options,
		() => {},
	);
	expect(backend.calls).toBe(3);
	expect(result.at(-1)?.content).toBe("done");
});

test("response hooks settle before assistant events and tool execution", async () => {
	const order: string[] = [];
	const controller = new AbortController();
	const backend = new FakeBackend([
		() => ({
			content: "working",
			toolCalls: [{ id: "call-1", name: "noop", arguments: "{}" }],
			stopReason: "stop",
		}),
		() => textResponse("done"),
	]);
	const options = config(backend);
	options.signal = controller.signal;
	const bus = new HookBus();
	bus.on("afterProviderResponse", async (_context, signal) => {
		assertSignal(signal);
		await Promise.resolve();
		order.push("hook settled");
	});
	options.hooks = bus.toHooks();
	await runAgentLoop(
		{
			messages: [],
			tools: [
				{
					...tool,
					execute: async () => {
						order.push("tool");
						return "ok";
					},
				},
			],
		},
		prompts,
		options,
		async event => {
			if (event.type === "message_end" && event.message?.role === "assistant") {
				await Promise.resolve();
				order.push("assistant delivered");
			}
		},
	);
	expect(order.slice(0, 3)).toEqual([
		"hook settled",
		"assistant delivered",
		"tool",
	]);
	function assertSignal(signal: AbortSignal | undefined): void {
		expect(signal).toBeDefined();
		expect(signal?.aborted).toBe(false);
	}
});

test("an already-cancelled run preserves steering and skips start hooks", async () => {
	const backend = new FakeBackend([]);
	const options = config(backend);
	options.signal = AbortSignal.abort();
	let drains = 0;
	let starts = 0;
	options.hooks = {
		getSteeringMessages: () => {
			drains++;
			return [];
		},
		beforeAgentStart: () => {
			starts++;
			return undefined;
		},
	};
	await runAgentLoop({ messages: [] }, prompts, options, () => {});
	expect(drains).toBe(0);
	expect(starts).toBe(0);
	expect(backend.calls).toBe(0);
});

for (const replacement of ["hook prompt", ""]) {
	test(`start hook applies prompt ${JSON.stringify(replacement)} only to this run`, async () => {
		const backend = new FakeBackend([
			messages => {
				expect(messages[0]?.content).toBe(replacement);
				return textResponse("done");
			},
		]);
		const options = config(backend);
		options.hooks = {
			beforeAgentStart: () => ({ systemPrompt: replacement }),
		};
		const context = Object.freeze({
			systemPrompt: "original",
			messages: [] as Message[],
		});
		await runAgentLoop(context, prompts, Object.freeze(options), () => {});
		expect(context.systemPrompt).toBe("original");
		expect(context.messages).toEqual([]);
		expect(options.systemPrompt).toBe("original");
	});
}

test("partial refresh retains the prompt and executable tools across turns", async () => {
	const backend = new FakeBackend([
		() => ({
			content: "working",
			toolCalls: [{ id: "call-1", name: "noop", arguments: "{}" }],
			stopReason: "stop",
		}),
		(messages, options) => {
			expect(messages[0]?.content).toBe("original");
			expect(options.tools).toHaveLength(1);
			expect(options.temperature).toBe(0.25);
			return textResponse("done");
		},
	]);
	const options = config(backend);
	options.refreshNextTurnConfig = () => ({ temperature: 0.25 });
	const context = Object.freeze({
		systemPrompt: "original",
		messages: [] as Message[],
		tools: [tool],
	});
	await runAgentLoop(context, prompts, Object.freeze(options), () => {});
	expect(backend.calls).toBe(2);
	expect(options.temperature).toBeUndefined();
	expect(context.messages).toEqual([]);
});

test("steering arriving during preparation reaches the next request with refreshed config", async () => {
	const preparing = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	let steering: Message[] = [];
	const backend = new FakeBackend([
		() => ({
			content: "working",
			toolCalls: [{ id: "call-1", name: "noop", arguments: "{}" }],
			stopReason: "stop",
		}),
		(messages, options) => {
			expect(messages[0]?.content).toBe("refreshed");
			expect(options.temperature).toBe(0.4);
			expect(
				messages.some(message => message.content === "steer while preparing"),
			).toBe(true);
			expect(
				messages.some(message => message.content === "prepared guidance"),
			).toBe(true);
			return textResponse("done");
		},
	]);
	const options = config(backend);
	options.refreshNextTurnConfig = () => ({
		systemPrompt: "refreshed",
		temperature: 0.4,
	});
	options.hooks = {
		getSteeringMessages: () => {
			const pending = steering;
			steering = [];
			return pending;
		},
		prepareNextTurn: async ({ messages, iteration }) => {
			if (iteration !== 1) return;
			preparing.resolve();
			await resume.promise;
			return {
				messages: [...messages, { role: "user", content: "prepared guidance" }],
			};
		},
	};
	const run = runAgentLoop(
		{ messages: [], tools: [tool] },
		prompts,
		options,
		() => {},
	);
	await preparing.promise;
	steering = [{ role: "user", content: "steer while preparing" }];
	resume.resolve();
	const result = await run;
	expect(result.at(-1)?.content).toBe("done");
	expect(backend.calls).toBe(2);
});

test("a named hook choice exposes just the required deferred schema for one turn", async () => {
	const seen: string[][] = [];
	const backend = new FakeBackend(
		[0, 1].map(index => (_, options) => {
			seen.push(
				(options.tools ?? []).map(
					def => (def.function as { name: string }).name,
				),
			);
			return index === 0
				? {
						content: "",
						toolCalls: [{ id: "forced", name: "noop", arguments: "{}" }],
						stopReason: "stop" as const,
					}
				: textResponse("done");
		}),
	);
	const tools = [
		{ ...tool, deferred: true },
		{ ...tool, name: "other", deferred: true },
	];
	await runAgentLoop(
		{ messages: [], tools },
		prompts,
		{
			...config(backend),
			tools,
			hooks: {
				getToolChoice: ({ iteration }) =>
					iteration === 1 ? { hard: true, toolChoice: "noop" } : undefined,
			},
		},
		() => {},
	);
	expect(seen).toEqual([["noop", "search_tools"], ["search_tools"]]);
});
