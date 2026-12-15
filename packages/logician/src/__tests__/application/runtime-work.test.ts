import { expect, test } from "bun:test";
import { AgentRuntime } from "../../application/agent-runtime.ts";
import { RuntimeWork } from "../../application/lifecycle/runtime-work.ts";

test("runtime work starts all cancellations before draining and returns the session abort result", async () => {
	const release = Promise.withResolvers<void>();
	const calls: string[] = [];
	const outcome = {
		clearedSteering: ["queued"],
		clearedFollowUp: [],
		clearedNextTurn: [],
	};
	let active = true;
	const work = new RuntimeWork(
		[
			{
				isActive: () => active,
				cancel: () => {
					calls.push("worker");
					return release.promise;
				},
			},
			{
				cancel: () => {
					calls.push("other");
				},
			},
		],
		async () => {
			calls.push("session");
			return outcome;
		},
	);
	expect(work.isActive()).toBe(true);
	const cancelling = work.cancel();
	expect(calls).toEqual(["session", "worker", "other"]);
	active = false;
	expect(work.isActive()).toBe(false);
	release.resolve();
	expect(await cancelling).toBe(outcome);
});

test("runtime cancellation retains synchronous and asynchronous failures after draining every worker", async () => {
	const release = Promise.withResolvers<void>();
	const sync = new Error("synchronous adapter failure");
	const asyncFailure = new Error("asynchronous adapter failure");
	let drained = false;
	const work = new RuntimeWork(
		[
			{
				cancel: () => {
					throw sync;
				},
			},
			{
				cancel: async () => {
					throw asyncFailure;
				},
			},
			{
				cancel: async () => {
					await release.promise;
					drained = true;
				},
			},
		],
		async () => null,
	);
	const cancelling = work.cancel().catch(error => error);
	expect(drained).toBe(false);
	release.resolve();
	const error = await cancelling;
	expect(error).toBeInstanceOf(AggregateError);
	expect(error.errors).toEqual([sync, asyncFailure]);
	expect(drained).toBe(true);
});

test("runtime stop closes every admission and shares cleanup despite reentrancy and failures", async () => {
	const calls: string[] = [];
	const release = Promise.withResolvers<void>();
	const admission = new Error("admission failed");
	const cleanup = new Error("cleanup failed");
	let reentrant: Promise<void> | undefined;
	const work = new RuntimeWork(
		[
			{
				closeAdmission: () => {
					calls.push("first");
					reentrant = work.stop(async () => {
						calls.push("wrong cleanup");
					});
					throw admission;
				},
			},
			{
				closeAdmission: () => {
					calls.push("second");
				},
			},
		],
		async () => null,
	);
	const stopping = work.stop(async () => {
		calls.push("cleanup");
		await release.promise;
		throw cleanup;
	});
	const observed = stopping.catch(error => error);
	expect(calls).toEqual(["first", "second"]);
	expect(reentrant).toBe(stopping);
	expect(work.stop(async () => {})).toBe(stopping);
	release.resolve();
	const error = await observed;
	expect(error).toBeInstanceOf(AggregateError);
	expect(error.errors).toEqual([admission, cleanup]);
	expect(calls).toEqual(["first", "second", "cleanup"]);
});

test("public runtime stop is shared and closes turn admission synchronously", async () => {
	const runtime = new AgentRuntime({
		baseUrl: "http://127.0.0.1:1",
		model: "test",
		runtimeHooksEnabled: false,
		tools: [
			{
				name: "noop",
				description: "test",
				parameters: { type: "object", properties: {} },
				execute: async () => "ok",
			},
		],
	});
	const stopping = runtime.stop();
	expect(runtime.stop()).toBe(stopping);
	await expect(runtime.sendMessage("after shutdown began")).rejects.toThrow(
		/stopped/i,
	);
	await stopping;
	expect(runtime.isActive()).toBe(false);
});

test("runtime reset rejects admitted work before clearing tasks and succeeds once idle", async () => {
	const runtime = new AgentRuntime({
		baseUrl: "http://127.0.0.1:1",
		model: "test",
		runtimeHooksEnabled: false,
	});
	try {
		const todo = runtime.getTools().get("todo");
		if (!todo) throw new Error("Missing todo tool");
		await todo.execute(
			{ op: "init", items: [{ phase: "Work", items: ["Preserve task"] }] },
			{},
		);
		const pending = runtime.executePythonCommand("print('done')");
		expect(runtime.isActive()).toBe(true);
		expect(() => runtime.reset()).toThrow("Interrupt active work");
		const preserved = await todo.execute({ op: "view" }, {});
		expect(
			typeof preserved === "string" ? preserved : preserved.content,
		).toContain("Preserve task");
		await pending;
		await runtime.reset();
		const cleared = await todo.execute({ op: "view" }, {});
		expect(typeof cleared === "string" ? cleared : cleared.content).toBe(
			"No tasks.",
		);
	} finally {
		await runtime.stop();
	}
});
