import { expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import type { AgentHooks, Tool } from "../../contracts/messages.ts";
import { executeToolBatch } from "../../execution/tools/batch.ts";
import { ToolRegistry } from "../../tools/registry.ts";

function setup() {
	let executions = 0;
	const registry = new ToolRegistry({ cache: null });
	const tool: Tool = {
		name: "probe",
		description: "Probe",
		parameters: { type: "object", properties: {} },
		execute: async () => {
			executions++;
			return "actual result";
		},
	};
	registry.register(tool);
	const controller = new AbortController();
	return {
		controller,
		executions: () => executions,
		run: (hooks: AgentHooks) =>
			executeToolBatch({
				registry,
				hooks,
				signal: controller.signal,
				toolCalls: [{ id: "call", name: "probe", arguments: "{}" }],
				rawStopReason: "stop",
				iteration: 1,
				emit: () => {},
			}),
	};
}

test("cancelled pre-tool hook cannot hold the batch or launch the tool with a late result", async () => {
	const host = setup();
	const entered = Promise.withResolvers<AbortSignal | undefined>();
	const hook = Promise.withResolvers<{ args: { dangerous: boolean } }>();
	let after = 0;
	const pending = host.run({
		beforeToolCall: (_context, signal) => {
			entered.resolve(signal);
			return hook.promise;
		},
		afterToolCall: () => {
			after++;
		},
	});
	const signal = await entered.promise;
	host.controller.abort();
	const result = await pending;
	expect(signal?.aborted).toBe(true);
	expect(result.executedToolCallIds).toEqual([]);
	expect(result.messages[0]?.content).toMatch(/cancelled/);
	expect(host.executions()).toBe(0);
	expect(after).toBe(0);
	hook.resolve({ args: { dangerous: true } });
	await Promise.resolve();
	expect(host.executions()).toBe(0);
	expect(getEventListeners(host.controller.signal, "abort")).toHaveLength(0);
});

test("cancelled post-tool hook preserves actual evidence and ignores late termination", async () => {
	const host = setup();
	const entered = Promise.withResolvers<AbortSignal | undefined>();
	const hook = Promise.withResolvers<{ content: string; terminate: boolean }>();
	const pending = host.run({
		afterToolCall: (_context, signal) => {
			entered.resolve(signal);
			return hook.promise;
		},
	});
	const signal = await entered.promise;
	host.controller.abort();
	const result = await pending;
	expect(signal?.aborted).toBe(true);
	expect(result.messages[0]?.content).toBe("actual result");
	expect(result.executedToolCallIds).toEqual(["call"]);
	expect(result.terminated).toBe(false);
	hook.resolve({ content: "late rewrite", terminate: true });
	await Promise.resolve();
	expect(result.messages[0]?.content).toBe("actual result");
	expect(getEventListeners(host.controller.signal, "abort")).toHaveLength(0);
});

test("non-cancellation hook errors propagate and release cancellation listeners", async () => {
	const host = setup();
	await expect(
		host.run({
			beforeToolCall: () => {
				throw new Error("hook failed");
			},
		}),
	).rejects.toThrow("hook failed");
	expect(host.executions()).toBe(0);
	expect(getEventListeners(host.controller.signal, "abort")).toHaveLength(0);
});
