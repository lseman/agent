import { expect, test } from "bun:test";
import type { AgentEvent } from "../../contracts/messages.ts";
import { runAgentLoop } from "../../execution/agent-loop.ts";
import { executeToolBatch } from "../../execution/tools/batch.ts";
import type { ToolExecutionEvidence } from "../../policy/execution-policy.ts";
import { RunBudgetController } from "../../policy/run-budget.ts";
import { createVerifiedStopPolicy } from "../../policy/verified-stop-policy.ts";
import { PermissionPolicy } from "../../tools/permissions.ts";
import { ToolRegistry } from "../../tools/registry.ts";
import { FakeBackend } from "../fake-backend.ts";

function setup() {
	const registry = new ToolRegistry({ cache: null });
	let writes = 0;
	registry.register({
		name: "write",
		description: "write",
		parameters: { type: "object", properties: {} },
		execute: async () => {
			writes++;
			return {
				content: "changed",
				details: {
					mutation: { kind: "mutation", applied: true, changed: true },
				},
			};
		},
	});
	registry.register({
		name: "bash",
		description: "check",
		parameters: { type: "object", properties: {} },
		execute: async args => ({
			content: "test result contains error: as fixture text",
			isError: args.fail === true,
		}),
	});
	return { registry, writes: () => writes };
}

test("nested calls use the run budget and aggregate denials and failures", async () => {
	const { registry, writes } = setup();
	const budget = new RunBudgetController({ maxToolCalls: 3 });
	expect(budget.requestToolBatch(1).allowed).toBe(true);
	registry.register({
		name: "compose",
		description: "compose",
		parameters: { type: "object", properties: {} },
		execute: async (_args, ctx) => {
			await ctx.callTool?.("write", {});
			await ctx.callTool?.("bash", { command: "bun test" });
			try {
				await ctx.callTool?.("write", {});
			} catch {}
			return "finished";
		},
	});
	const batch = await executeToolBatch({
		registry,
		runBudget: budget,
		iteration: 1,
		rawStopReason: "stop",
		permissions: new PermissionPolicy({
			mode: "acceptAll",
			rules: { deny: ["bash"] },
		}),
		emit: () => {},
		toolCalls: [{ id: "parent", name: "compose", arguments: "{}" }],
	});
	expect(writes()).toBe(1);
	expect(budget.snapshot().toolCalls).toBe(3);
	expect(batch.budgetDenied?.allowed).toBe(false);
	expect(batch.executedToolCallIds.length).toBe(2);
	expect(batch.permissionDenials).toBe(1);
	expect(batch.failedToolCalls).toBe(1);
	expect(batch.messages.length).toBe(1);
});

test("verification uses nested execution evidence without exposing results in the transcript", async () => {
	const { registry } = setup();
	const evidence: ToolExecutionEvidence[] = [];
	registry.register({
		name: "compose",
		description: "compose",
		parameters: { type: "object", properties: {} },
		execute: async (args, ctx) => {
			await ctx.callTool?.("write", {});
			if (args.verify)
				await ctx.callTool?.("bash", { command: "bun test", fail: args.fail });
			return "done";
		},
	});
	for (const [args, needsVerification] of [
		[{}, true],
		[{ verify: true }, false],
		[{ verify: true, fail: true }, true],
	] as const) {
		evidence.length = 0;
		const batch = await executeToolBatch({
			registry,
			iteration: 1,
			rawStopReason: "stop",
			onToolEvidence: item => evidence.push(item),
			emit: () => {},
			toolCalls: [
				{ id: "parent", name: "compose", arguments: JSON.stringify(args) },
			],
		});
		const policy = createVerifiedStopPolicy();
		const decision = await policy.evaluate({
			messages: batch.messages,
			newMessages: batch.messages,
			iteration: 1,
			toolEvidence: evidence,
		});
		expect(decision?.action === "continue").toBe(needsVerification);
		expect(batch.messages.length).toBe(1);
		expect(batch.messages[0]?.content).toBe("done");
	}
});

test("the outer loop stops on a nested budget denial even if composition catches it", async () => {
	const { registry, writes } = setup();
	registry.register({
		name: "compose",
		description: "compose",
		parameters: { type: "object", properties: {} },
		execute: async (_args, ctx) => {
			await ctx.callTool?.("write", {});
			try {
				await ctx.callTool?.("write", {});
			} catch {}
			return "done";
		},
	});
	const backend = new FakeBackend([
		() => ({
			content: "",
			toolCalls: [{ id: "parent", name: "compose", arguments: "{}" }],
			stopReason: "stop",
		}),
	]);
	const events: AgentEvent[] = [];
	await runAgentLoop(
		{ messages: [], tools: registry.list() },
		[{ role: "user", content: "change" }],
		{
			backend,
			model: "fake",
			runBudget: { maxToolCalls: 2 },
			executionProfile: "minimal",
		},
		event => {
			events.push(event);
		},
	);
	expect(writes()).toBe(1);
	expect(backend.calls).toBe(1);
	expect(events.find(event => event.type === "agent_end")).toMatchObject({
		status: "blocked",
	});
});
