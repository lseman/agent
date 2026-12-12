import { describe, expect, test } from "bun:test";
import { TurnOrchestrator } from "../../application/lifecycle/turn-orchestrator.ts";
import type { RuntimeEvent } from "../../engine/contracts/events.ts";

describe("TurnOrchestrator", () => {
	test("orders prerequisites while keeping MCP discovery non-blocking", async () => {
		const calls: string[] = [];
		let releaseMcp: () => void = () => {};
		const mcp = new Promise<void>(resolve => {
			releaseMcp = resolve;
		});
		const turns = new TurnOrchestrator({
			extensionsReady: async () => {
				calls.push("extensions");
			},
			hasSession: () => false,
			steer: () => {},
			emit: () => {},
			ensureStartup: async () => {
				calls.push("startup");
			},
			isMcpLoaded: () => false,
			loadMcp: () => {
				calls.push("mcp");
				return mcp;
			},
			reportMcpError: () => {},
			runTurn: async message => {
				calls.push(`turn:${message}`);
			},
		});

		await turns.submit("hello");
		expect(calls).toEqual(["extensions", "startup", "mcp", "turn:hello"]);
		releaseMcp();
	});

	test("routes a concurrent submission to steering", async () => {
		let releaseTurn: () => void = () => {};
		const activeTurn = new Promise<void>(resolve => {
			releaseTurn = resolve;
		});
		const steered: string[] = [];
		const events: RuntimeEvent[] = [];
		const turns = new TurnOrchestrator({
			extensionsReady: async () => {},
			hasSession: () => true,
			steer: message => steered.push(message),
			emit: event => events.push(event),
			ensureStartup: async () => {},
			isMcpLoaded: () => true,
			loadMcp: async () => {},
			reportMcpError: () => {},
			runTurn: () => activeTurn,
		});

		const first = turns.submit("first");
		await Promise.resolve();
		await turns.submit("change direction");
		expect(steered).toEqual(["change direction"]);
		expect(events).toContainEqual({
			type: "steered",
			message: "change direction",
		});
		releaseTurn();
		await first;
	});
});

function cancellableTurns(
	overrides: Partial<
		import("../../application/lifecycle/turn-orchestrator.ts").TurnOrchestratorDependencies
	> = {},
) {
	const started: string[] = [];
	const turns = new TurnOrchestrator({
		extensionsReady: async () => {},
		hasSession: () => false,
		steer: () => {},
		emit: () => {},
		ensureStartup: async () => {},
		isMcpLoaded: () => true,
		loadMcp: async () => {},
		reportMcpError: () => {},
		runTurn: async message => {
			started.push(message);
		},
		...overrides,
	});
	return { turns, started };
}

test("cancellation during extension loading settles promptly and cannot start later", async () => {
	const extensions = Promise.withResolvers<void>();
	const state = cancellableTurns({ extensionsReady: () => extensions.promise });
	const pending = state.turns.submit("obsolete");
	expect(state.turns.isActive()).toBe(true);
	await state.turns.cancel();
	await pending;
	expect(state.turns.isActive()).toBe(false);
	extensions.resolve();
	await Promise.resolve();
	expect(state.started).toEqual([]);
	await state.turns.submit("fresh");
	expect(state.started).toEqual(["fresh"]);
});

test("cancellation drains active work and invalidates queued submissions", async () => {
	const entered = Promise.withResolvers<AbortSignal | undefined>();
	const finished = Promise.withResolvers<void>();
	const started: string[] = [];
	const state = cancellableTurns({
		runTurn: async (_message, signal) => {
			started.push(_message);
			entered.resolve(signal);
			await finished.promise;
		},
	});
	const active = state.turns.submit("active");
	const signal = await entered.promise;
	const queued = state.turns.submit("queued");
	let settled = false;
	const cancellation = state.turns.cancel().then(() => {
		settled = true;
	});
	expect(signal?.aborted).toBe(true);
	await Promise.resolve();
	expect(settled).toBe(false);
	finished.resolve();
	await Promise.all([active, queued, cancellation]);
	expect(started).toEqual(["active"]);
	expect(state.turns.isActive()).toBe(false);
});

test("cancellation during plugin startup prevents prompt admission", async () => {
	const entered = Promise.withResolvers<void>();
	const startup = Promise.withResolvers<void>();
	const state = cancellableTurns({
		ensureStartup: () => {
			entered.resolve();
			return startup.promise;
		},
	});
	const pending = state.turns.submit("obsolete");
	await entered.promise;
	await state.turns.cancel();
	await pending;
	startup.resolve();
	await Promise.resolve();
	expect(state.started).toEqual([]);
});

test("a fresh submission during cancellation queues instead of steering the cancelled run", async () => {
	const entered = Promise.withResolvers<void>();
	const finished = Promise.withResolvers<void>();
	const messages: string[] = [];
	const steered: string[] = [];
	const state = cancellableTurns({
		hasSession: () => true,
		steer: message => steered.push(message),
		runTurn: async message => {
			messages.push(message);
			if (message === "active") {
				entered.resolve();
				await finished.promise;
			}
		},
	});
	const active = state.turns.submit("active");
	await entered.promise;
	const cancellation = state.turns.cancel();
	const fresh = state.turns.submit("fresh");
	finished.resolve();
	await Promise.all([active, cancellation, fresh]);
	expect(messages).toEqual(["active", "fresh"]);
	expect(steered).toEqual([]);
});

test("shutdown closes admission before draining the active turn", async () => {
	const state = cancellableTurns();
	state.turns.closeAdmission();
	await expect(state.turns.submit("late")).rejects.toThrow(
		"stopped accepting messages",
	);
	expect(state.started).toEqual([]);
});
