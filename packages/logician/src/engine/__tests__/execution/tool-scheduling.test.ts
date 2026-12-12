import { expect, test } from "bun:test";
import type { Tool, ToolCall } from "../../contracts/messages.ts";
import { runAgentLoop } from "../../execution/agent-loop.ts";
import { executeToolBatch } from "../../execution/tools/batch.ts";
import { ToolRegistry } from "../../tools/registry.ts";
import { FakeBackend, textResponse } from "../fake-backend.ts";

const calls = (count: number): ToolCall[] =>
	Array.from({ length: count }, (_, index) => ({
		id: `call-${index}`,
		name: "work",
		arguments: JSON.stringify({ index }),
	}));
const makeTool = (execute: Tool["execute"]): Tool => ({
	name: "work",
	description: "test work",
	parameters: { type: "object", properties: {} },
	execute,
});
function batchOptions(tool: Tool, toolCalls: ToolCall[]) {
	const registry = new ToolRegistry({ cache: null });
	registry.register(tool);
	return {
		registry,
		toolCalls,
		rawStopReason: "stop" as const,
		toolExecution: "parallel" as const,
		maxParallelTools: 2,
		iteration: 1,
		emit: () => {},
	};
}

test("public loop honors the concurrency limit and keeps results in model order", async () => {
	const release = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	let active = 0;
	let peak = 0;
	let executions = 0;
	const tool = makeTool(async args => {
		active++;
		executions++;
		peak = Math.max(peak, active);
		if (active === 2) entered.resolve();
		await release.promise;
		active--;
		return String(args.index);
	});
	const toolCalls = calls(6);
	const backend = new FakeBackend([
		() => ({ content: "", toolCalls, stopReason: "stop" }),
		() => textResponse("done"),
	]);
	const running = runAgentLoop(
		{ systemPrompt: "test", messages: [], tools: [tool] },
		[{ role: "user", content: "work" }],
		{
			backend,
			model: "fake",
			tools: [tool],
			toolExecution: "parallel",
			maxParallelTools: 2,
			maxIterations: 2,
		},
		() => {},
	);
	await entered.promise;
	expect(executions).toBe(2);
	release.resolve();
	const messages = await running;
	expect(peak).toBe(2);
	expect(executions).toBe(6);
	expect(
		messages
			.filter(message => message.role === "tool")
			.map(message => message.content),
	).toEqual(["0", "1", "2", "3", "4", "5"]);
});

test("a hook failure cancels sibling hook waits and never admits queued tools", async () => {
	const siblingEntered = Promise.withResolvers<void>();
	const releaseSibling = Promise.withResolvers<void>();
	const failed = Promise.withResolvers<void>();
	const marker = new Error("after hook failed");
	const executed: number[] = [];
	const tool = makeTool(async args => {
		executed.push(Number(args.index));
		return "ok";
	});
	let siblingSignal: AbortSignal | undefined;
	let settled = false;
	const batch = executeToolBatch({
		...batchOptions(tool, calls(4)),
		hooks: {
			afterToolCall: async ({ toolCall }, signal) => {
				if (toolCall.id === "call-0") {
					await siblingEntered.promise;
					failed.resolve();
					throw marker;
				}
				siblingSignal = signal;
				siblingEntered.resolve();
				await releaseSibling.promise;
			},
		},
	});
	const observed = batch.then(
		() => {
			settled = true;
			return undefined;
		},
		error => {
			settled = true;
			return error;
		},
	);
	await failed.promise;
	await new Promise<void>(resolve => setImmediate(resolve));
	expect(siblingSignal?.aborted).toBe(true);
	expect(settled).toBe(true);
	expect(executed).toEqual([0, 1]);
	expect(await observed).toBe(marker);
	releaseSibling.resolve();
	await Promise.resolve();
	expect(executed).toEqual([0, 1]);
});

test("cancellation leaves an ordered result for every call without launching queued tools", async () => {
	const entered = Promise.withResolvers<void>();
	const controller = new AbortController();
	let executions = 0;
	const tool = makeTool(async (_args, context) => {
		executions++;
		if (executions === 2) entered.resolve();
		return new Promise<string>(resolve =>
			context.signal?.addEventListener("abort", () => resolve("aborted"), {
				once: true,
			}),
		);
	});
	const running = executeToolBatch({
		...batchOptions(tool, calls(6)),
		signal: controller.signal,
	});
	await entered.promise;
	controller.abort();
	const result = await running;
	expect(executions).toBe(2);
	expect(result.messages.map(message => message.tool_call_id)).toEqual(
		calls(6).map(call => call.id),
	);
	expect(result.executedToolCallIds).toEqual(["call-0", "call-1"]);
	for (const message of result.messages.slice(2))
		expect(message.content).toContain("cancelled");
});

for (const rejects of [false, true]) {
	test(`tool progress delivery ${rejects ? "failure is observed and drained" : "settles before completion"}`, async () => {
		const delivery = Promise.withResolvers<void>();
		const ready = Promise.withResolvers<void>();
		const marker = new Error("tool progress sink failed");
		let updateSettled = false;
		let batchSettled = false;
		const events: string[] = [];
		let lateUpdate: ((value: string) => void) | undefined;
		const tool = makeTool(async (_args, context) => {
			lateUpdate = context.onUpdate;
			if (rejects) context.onUpdate?.("reject");
			context.onUpdate?.("pending");
			ready.resolve();
			return "result";
		});
		const running = executeToolBatch({
			...batchOptions(tool, calls(1)),
			emit: event => {
				events.push(event.type);
				if (event.type === "tool_execution_update") {
					if (event.partialResult === "reject") return Promise.reject(marker);
					return delivery.promise.then(() => {
						updateSettled = true;
					});
				}
				if (event.type === "tool_execution_end")
					expect(updateSettled).toBe(true);
			},
		});
		const observed = running.then(
			() => {
				batchSettled = true;
				return undefined;
			},
			error => {
				batchSettled = true;
				return error;
			},
		);
		await ready.promise;
		await new Promise<void>(resolve => setImmediate(resolve));
		expect(batchSettled).toBe(false);
		expect(events).not.toContain("tool_execution_end");
		delivery.resolve();
		const error = await observed;
		expect(error).toBe(rejects ? marker : undefined);
		expect(updateSettled).toBe(true);
		const before = events.length;
		lateUpdate?.("late progress");
		expect(events.length).toBe(before);
	});
}

test("the default concurrency cap bounds large batches", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let executions = 0;
	const tool = makeTool(async () => {
		executions++;
		if (executions === 8) entered.resolve();
		await release.promise;
		return "ok";
	});
	const running = executeToolBatch({
		...batchOptions(tool, calls(12)),
		maxParallelTools: undefined,
	});
	await entered.promise;
	expect(executions).toBe(8);
	release.resolve();
	const result = await running;
	expect(executions).toBe(12);
	expect(result.messages).toHaveLength(12);
});

test("free slots admit new work without waiting for a slow sibling", async () => {
	const releaseFirst = Promise.withResolvers<void>();
	const lastEntered = Promise.withResolvers<void>();
	const started: number[] = [];
	const tool = makeTool(async args => {
		const index = Number(args.index);
		started.push(index);
		if (index === 0) await releaseFirst.promise;
		if (index === 3) lastEntered.resolve();
		return String(index);
	});
	const running = executeToolBatch(batchOptions(tool, calls(4)));
	await lastEntered.promise;
	expect(started).toEqual([0, 1, 2, 3]);
	releaseFirst.resolve();
	const result = await running;
	expect(result.messages.map(message => message.content)).toEqual([
		"0",
		"1",
		"2",
		"3",
	]);
});

for (const barrier of ["sequential", "throw", "invalid"] as const) {
	test(`argument-dependent scheduling honors hook-revised barriers (${barrier})`, async () => {
		const sharedEntered = Promise.withResolvers<void>();
		const releaseShared = Promise.withResolvers<void>();
		const exclusiveEntered = Promise.withResolvers<void>();
		const releaseExclusive = Promise.withResolvers<void>();
		const started: number[] = [];
		const resolved: unknown[] = [];
		const tool = makeTool(async args => {
			const index = Number(args.index);
			started.push(index);
			if (index < 2) {
				if (started.length === 2) sharedEntered.resolve();
				await releaseShared.promise;
			}
			if (index === 2) {
				exclusiveEntered.resolve();
				await releaseExclusive.promise;
			}
			return String(index);
		});
		tool.executionMode = args => {
			resolved.push(args.mode);
			if (args.mode !== "barrier") return "parallel";
			if (barrier === "throw") throw new Error("resolver failed");
			return barrier as "sequential";
		};
		const running = executeToolBatch({
			...batchOptions(tool, calls(5)),
			hooks: {
				beforeToolCall: ({ args }) => ({
					args: { ...args, mode: args.index === 2 ? "barrier" : "shared" },
				}),
			},
		});
		await sharedEntered.promise;
		expect(started).toEqual([0, 1]);
		releaseShared.resolve();
		await exclusiveEntered.promise;
		expect(started).toEqual([0, 1, 2]);
		releaseExclusive.resolve();
		const batch = await running;
		expect(started).toEqual([0, 1, 2, 3, 4]);
		expect(resolved).toEqual([
			"shared",
			"shared",
			"barrier",
			"shared",
			"shared",
		]);
		expect(batch.messages.map(message => message.content)).toEqual([
			"0",
			"1",
			"2",
			"3",
			"4",
		]);
	});
}
