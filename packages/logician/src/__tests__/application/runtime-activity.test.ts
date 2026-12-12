import { describe, expect, test } from "bun:test";
import { RuntimeActivity } from "../../application/events/runtime-activity.ts";
import type { RuntimeEvent } from "../../engine/contracts/events.ts";
import type { AgentEvent } from "../../engine/index.ts";

describe("RuntimeActivity", () => {
	test("owns context, retry, repair, and subagent state", () => {
		const events: RuntimeEvent[] = [];
		const activity = new RuntimeActivity({
			emit: event => events.push(event),
			runPhase: () => "running",
		});
		activity.handle({
			type: "context_update",
			tokens: 42,
			maxTokens: 100,
		} as AgentEvent);
		activity.handle({
			type: "agent_retry_start",
			attempt: 2,
			maxRetries: 3,
		} as AgentEvent);
		activity.handle({
			type: "subagent_start",
			agentId: "worker-1",
		} as AgentEvent);

		expect(activity.context()).toEqual({ tokens: 42, maxTokens: 100 });
		expect(events.at(-1)).toMatchObject({
			type: "runtime_status",
			retry: "2/3",
			activeSubagents: 1,
		});
	});

	test("does not emit status before a session has a run phase", () => {
		const events: RuntimeEvent[] = [];
		const activity = new RuntimeActivity({
			emit: event => events.push(event),
			runPhase: () => undefined,
		});
		activity.handle({ type: "agent_retry_end" } as AgentEvent);
		expect(events.some(event => event.type === "runtime_status")).toBe(false);
	});
});

for (const status of ["completed", "cancelled", "failed"] as const) {
	test(`terminal ${status} clears run indicators while preserving independently active subagents`, () => {
		const events: RuntimeEvent[] = [];
		const activity = new RuntimeActivity({
			emit: event => events.push(event),
			runPhase: () => "idle",
		});
		activity.handle({
			type: "agent_retry_start",
			attempt: 1,
			maxRetries: 3,
		} as AgentEvent);
		activity.handle({
			type: "repair_nudge",
			repairStage: "verification",
		} as AgentEvent);
		activity.handle({
			type: "subagent_start",
			agentId: "worker",
		} as AgentEvent);
		activity.handle({ type: "agent_end", status } as AgentEvent);
		expect(events.at(-1)).toMatchObject({
			type: "runtime_status",
			retry: undefined,
			repair: undefined,
			activeSubagents: 1,
		});
		activity.handle({ type: "subagent_end", agentId: "worker" } as AgentEvent);
		expect(events.at(-1)).toMatchObject({ activeSubagents: 0 });
	});
}

test("conversation activity reset clears all transient fields and publishes the reset", () => {
	const events: RuntimeEvent[] = [];
	const activity = new RuntimeActivity({
		emit: event => events.push(event),
		runPhase: () => "idle",
	});
	activity.setContext(42, 100);
	activity.handle({
		type: "agent_retry_start",
		attempt: 1,
		maxRetries: 3,
	} as AgentEvent);
	activity.handle({
		type: "repair_nudge",
		repairStage: "verification",
	} as AgentEvent);
	activity.handle({ type: "subagent_start", agentId: "worker" } as AgentEvent);
	activity.reset();
	expect(activity.context()).toEqual({ tokens: 0, maxTokens: undefined });
	expect(events.at(-1)).toMatchObject({
		type: "runtime_status",
		retry: undefined,
		repair: undefined,
		activeSubagents: 0,
	});
});
