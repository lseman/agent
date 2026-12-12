import { expect, test } from "bun:test";
import { SubagentCoordinator } from "../../application/delegation/subagent-coordinator.ts";
import type { AgentSession } from "../../engine/agent/agent-session.ts";
import type {
	AgentConfig,
	LLMBackend,
	Message,
	Tool,
} from "../../engine/index.ts";

function createCoordinator(tool: Tool) {
	const history: Message[] = [];
	const errors: unknown[] = [];
	let sessionLookups = 0;
	const coordinator = new SubagentCoordinator({
		config: () => ({ cwd: "/tmp" }) as AgentConfig,
		backend: {} as LLMBackend,
		cwd: "/tmp",
		projectTrusted: false,
		getEnabledPluginRoots: () => [],
		onToolAdded: () => {},
		getDefaultTools: () => [tool],
		ensureSession: () => {
			sessionLookups++;
			return {
				appendMessages: (messages: Message[]) => history.push(...messages),
			} as unknown as AgentSession;
		},
		emit: () => {},
		reportError: error => errors.push(error),
	});
	return { coordinator, history, errors, sessionLookups: () => sessionLookups };
}

test("direct subagent cancellation drains execution and records against the original session", async () => {
	const entered = Promise.withResolvers<AbortSignal | undefined>();
	const released = Promise.withResolvers<void>();
	const state = createCoordinator({
		name: "spawn_agent",
		description: "test",
		parameters: {},
		execute: async (_args, context) => {
			entered.resolve(context.signal);
			await released.promise;
			return "late successful output";
		},
	});
	await state.coordinator.inject();
	state.coordinator.spawnDirectly("work");
	const signal = await entered.promise;
	expect(state.coordinator.isActive()).toBe(true);
	let settled = false;
	const cancelling = state.coordinator.cancel().then(() => {
		settled = true;
	});
	expect(signal?.aborted).toBe(true);
	await Promise.resolve();
	expect(settled).toBe(false);
	released.resolve();
	await cancelling;
	expect(state.coordinator.isActive()).toBe(false);
	expect(state.history.at(-1)?.content).toBe("Cancelled");
	expect(state.sessionLookups()).toBe(1);
	expect(state.errors).toEqual([]);
});

test("cancellation clears pending direct spawns before discovery finishes", async () => {
	let executions = 0;
	const state = createCoordinator({
		name: "spawn_agent",
		description: "test",
		parameters: {},
		execute: async () => {
			executions++;
			return "done";
		},
	});
	state.coordinator.spawnDirectly("pending");
	expect(state.coordinator.isActive()).toBe(true);
	await state.coordinator.cancel();
	await state.coordinator.inject();
	expect(executions).toBe(0);
	state.coordinator.closeAdmission();
	state.coordinator.spawnDirectly("after shutdown");
	expect(state.coordinator.isActive()).toBe(false);
	expect(state.sessionLookups()).toBe(0);
});

test("cancellation before direct tool execution prevents its side effects", async () => {
	let executions = 0;
	const state = createCoordinator({
		name: "spawn_agent",
		description: "test",
		parameters: {},
		execute: async () => {
			executions++;
			return "unexpected";
		},
	});
	await state.coordinator.inject();
	state.coordinator.spawnDirectly("cancel immediately");
	await state.coordinator.cancel();
	expect(executions).toBe(0);
	expect(state.coordinator.isActive()).toBe(false);
	expect(state.errors).toEqual([]);
});
