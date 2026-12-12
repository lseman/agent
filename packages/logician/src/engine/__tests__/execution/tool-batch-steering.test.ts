import { expect, test } from "bun:test";
import type { AgentEvent, Message, Tool } from "../../contracts/messages.ts";
import { runAgentLoop } from "../../execution/agent-loop.ts";
import { STEERED_TOOL_RESULT } from "../../execution/tools/types.ts";
import { FakeBackend, textResponse } from "../fake-backend.ts";

for (const concurrency of [1, 2]) {
	test(`steering during a batch skips unstarted tools at concurrency ${concurrency}`, async () => {
		const pending: Message[] = [];
		const executed: number[] = [];
		const events: AgentEvent[] = [];
		let release = () => {};
		const ready = new Promise<void>(resolve => {
			release = resolve;
		});
		const tool: Tool = {
			name: "work",
			description: "do work",
			parameters: {
				type: "object",
				properties: { index: { type: "number" } },
				required: ["index"],
			},
			execute: async args => {
				const index = Number(args.index);
				executed.push(index);
				if (executed.length === concurrency) {
					pending.push({
						role: "user",
						content: "Change direction; stop the old work.",
					});
					release();
				}
				await ready;
				return `finished ${index}`;
			},
		};
		const calls = Array.from({ length: 4 }, (_, index) => ({
			id: `call-${index}`,
			name: "work",
			arguments: JSON.stringify({ index }),
		}));
		const backend = new FakeBackend([
			() => ({
				content: "Starting work",
				toolCalls: calls,
				stopReason: "stop",
			}),
			messages => {
				const results = messages.filter(message => message.role === "tool");
				expect(results.map(message => message.tool_call_id)).toEqual(
					calls.map(call => call.id),
				);
				expect(
					results
						.slice(concurrency)
						.every(message => message.content === STEERED_TOOL_RESULT),
				).toBe(true);
				expect(messages.at(-1)?.content).toBe(
					"Change direction; stop the old work.",
				);
				return textResponse("Following the updated instruction.");
			},
		]);
		const messages = await runAgentLoop(
			{ systemPrompt: "test", messages: [], tools: [tool] },
			[{ role: "user", content: "Do the old work" }],
			{
				backend,
				model: "fake",
				executionProfile: "minimal",
				maxIterations: 3,
				toolExecution: "parallel",
				maxParallelTools: concurrency,
				hooks: { getSteeringMessages: () => pending.splice(0, 1) },
			},
			event => {
				events.push(event);
			},
		);
		expect(executed).toEqual(
			Array.from({ length: concurrency }, (_, index) => index),
		);
		expect(backend.calls).toBe(2);
		expect(messages.filter(message => message.role === "tool")).toHaveLength(4);
		expect(
			messages.filter(
				message => message.content === "Change direction; stop the old work.",
			),
		).toHaveLength(1);
		expect(
			events.filter(event => event.type === "tool_execution_end"),
		).toHaveLength(4);
		expect(
			events.some(
				event => event.type === "agent_end" && event.status === "completed",
			),
		).toBe(true);
	});
}

test("steering preserves running composition and skips its unstarted sibling without recording a tool failure", async () => {
	const { executeToolBatch } = await import("../../execution/tools/batch.ts");
	const { ToolRegistry } = await import("../../tools/registry.ts");
	const registry = new ToolRegistry({ cache: null });
	let queued = false;
	let nestedCalls = 0;
	let polls = 0;
	registry.register({
		name: "nested",
		description: "nested",
		parameters: { type: "object" },
		execute: async () => {
			nestedCalls++;
			return "nested completed";
		},
	});
	registry.register({
		name: "compose",
		description: "compose",
		parameters: { type: "object" },
		execute: async (_args, context) => {
			queued = true;
			return (
				(await context.callTool?.("nested", {}))?.content ??
				"missing nested result"
			);
		},
	});
	const result = await executeToolBatch({
		registry,
		iteration: 1,
		rawStopReason: "stop",
		toolExecution: "sequential",
		emit: () => {},
		toolCalls: [
			{ id: "parent", name: "compose", arguments: "{}" },
			{ id: "sibling", name: "nested", arguments: "{}" },
		],
		getSteeringMessages: async () => {
			polls++;
			return queued ? [{ role: "user", content: "change direction" }] : [];
		},
	});
	expect(polls).toBe(2);
	expect(nestedCalls).toBe(1);
	expect(result.messages.map(message => message.content)).toEqual([
		"nested completed",
		STEERED_TOOL_RESULT,
	]);
	expect(result.failedToolCalls).toBe(0);
	expect(result.executedToolCallIds).toHaveLength(2);
	expect(result.executedToolCallIds).not.toContain("sibling");
	expect(result.steeringMessages?.map(message => message.content)).toEqual([
		"change direction",
	]);
});

for (const cancel of [false, true]) {
	test(`captured steering remains in history when ${cancel ? "cancellation" : "the iteration limit"} prevents the next request`, async () => {
		const controller = new AbortController();
		const pending: Message[] = [];
		const tool: Tool = {
			name: "work",
			description: "work",
			parameters: { type: "object" },
			execute: async () => {
				pending.push({ role: "user", content: "keep this instruction" });
				return "finished";
			},
		};
		const backend = new FakeBackend([
			() => ({
				content: "work",
				stopReason: "stop",
				toolCalls: [
					{ id: "first", name: "work", arguments: "{}" },
					{ id: "skipped", name: "work", arguments: "{}" },
				],
			}),
		]);
		const messages = await runAgentLoop(
			{ messages: [], tools: [tool] },
			[{ role: "user", content: "start" }],
			{
				backend,
				model: "fake",
				executionProfile: "minimal",
				maxIterations: 1,
				signal: controller.signal,
				hooks: { getSteeringMessages: () => pending.splice(0, 1) },
			},
			event => {
				if (
					cancel &&
					event.type === "tool_execution_end" &&
					event.toolCallId === "skipped"
				)
					controller.abort();
			},
		);
		expect(backend.calls).toBe(1);
		expect(messages.at(-1)?.content).toBe("keep this instruction");
		expect(messages.filter(message => message.role === "tool")).toHaveLength(2);
	});
}

test("steering arriving with the provider response takes precedence over tool termination", async () => {
	let executed = false;
	const pending: Message[] = [];
	const tool: Tool = {
		name: "work",
		description: "work",
		parameters: { type: "object" },
		execute: async () => {
			executed = true;
			return "unexpected";
		},
	};
	const backend = new FakeBackend([
		() => {
			pending.push({ role: "user", content: "new direction" });
			return {
				content: "work",
				stopReason: "stop",
				toolCalls: [{ id: "skipped", name: "work", arguments: "{}" }],
			};
		},
		messages => {
			expect(messages.at(-1)?.content).toBe("new direction");
			return textResponse("updated");
		},
	]);
	await runAgentLoop(
		{ messages: [], tools: [tool] },
		[{ role: "user", content: "start" }],
		{
			backend,
			model: "fake",
			executionProfile: "minimal",
			maxIterations: 3,
			hooks: {
				getSteeringMessages: () => pending.splice(0, 1),
				afterToolCall: () => ({ terminate: true }),
			},
		},
		() => {},
	);
	expect(executed).toBe(false);
	expect(backend.calls).toBe(2);
});
