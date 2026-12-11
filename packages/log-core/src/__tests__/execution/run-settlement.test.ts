import { expect, test } from "bun:test";
import type { AgentEvent } from "../../contracts/messages.ts";
import { runAgentLoop } from "../../execution/agent-loop.ts";
import { evaluateStopPolicies } from "../../policy/execution-policy.ts";
import { FakeBackend, textResponse } from "../fake-backend.ts";

test("an empty continuation abstains so a later stop policy can decide", async () => {
	const decision = await evaluateStopPolicies(
		[
			() => ({ action: "continue", messages: [] }),
			() => ({
				action: "finish",
				status: "completed",
				summary: "explicit stop",
			}),
		],
		{ messages: [], newMessages: [], iteration: 1 },
	);
	expect(decision).toMatchObject({
		action: "finish",
		summary: "explicit stop",
	});
});

test("idle settlement handles queued work before policies and emits verification once", async () => {
	const backend = new FakeBackend([
		() => textResponse("first"),
		() => textResponse("done"),
	]);
	const events: AgentEvent[] = [];
	const order: string[] = [];
	let queued = true;
	await runAgentLoop(
		{ messages: [] },
		[{ role: "user", content: "work" }],
		{
			backend,
			model: "fake",
			executionProfile: "autonomous",
			maxIterations: 5,
			acceptance: { verify: [{ id: "check", command: "printf ok" }] },
			hooks: {
				getFollowUpMessages: () => {
					order.push("queue");
					if (!queued) return [];
					queued = false;
					return [{ role: "user", content: "one more" }];
				},
			},
			stopPolicies: [
				() => {
					order.push("policy");
					return undefined;
				},
			],
		},
		event => {
			events.push(event);
		},
	);
	expect(backend.calls).toBe(2);
	expect(order).toEqual(["queue", "queue", "policy"]);
	expect(
		events.filter(event => event.type === "acceptance_verify"),
	).toHaveLength(1);
	expect(events.find(event => event.type === "agent_end")).toMatchObject({
		status: "completed",
	});
});
