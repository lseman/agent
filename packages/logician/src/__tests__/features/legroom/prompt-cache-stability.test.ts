import { describe, expect, test } from "bun:test";
import { LegroomGateway } from "../../../features/legroom/legroom-gateway.ts";

function stubWorker(gateway: unknown, stub: Record<string, unknown>): void {
	Object.defineProperty(gateway, "worker", { value: stub, configurable: true });
}

const msg = (role: string, content: string) => ({ role, content });

describe("LegroomGateway prompt-cache behavior", () => {
	function make(config: Record<string, unknown> = {}) {
		const gateway = new LegroomGateway({ mode: "sdk", config });
		const callSizes: number[] = [];
		stubWorker(gateway, {
			compress: async (messages: Record<string, unknown>[]) => {
				callSizes.push(messages.length);
				return messages.map(m => ({ ...m, legroom: "done" }));
			},
			close: () => {},
		});
		return { gateway, callSizes };
	}

	const hookCtx = (messages: unknown[]) => ({
		payload: { messages },
		model: "m",
	});

	test("identical payload is served from the memo without a worker call", async () => {
		const { gateway, callSizes } = make();
		const hooks = gateway.createHooks(undefined);
		const build = () => [
			msg("system", "sys"),
			msg("user", "q1"),
			msg("assistant", "a1"),
			msg("user", "q2"),
		];
		await hooks.beforeProviderPayload?.(hookCtx(build()));
		await hooks.beforeProviderPayload?.(hookCtx(build()));
		// Cold pass only; the retry-shaped second call never reaches the worker.
		expect(callSizes).toEqual([4]);
	});

	test("append-only growth sends only the unstable tail and splices", async () => {
		const { gateway, callSizes } = make();
		const hooks = gateway.createHooks(undefined);
		const first = [
			msg("system", "sys"),
			msg("user", "q1"),
			msg("assistant", "a1"),
			msg("user", "q2"),
			msg("assistant", "a2"),
		];
		const r1 = await hooks.beforeProviderPayload?.(hookCtx(first));
		const firstResult = r1?.payload.messages as Record<string, unknown>[];
		// default protect_recent = 3 → stable prefix = first 2 messages;
		// tail = last 3 (previously protected) + 2 new = 5 messages.
		const second = [...first, msg("user", "q3"), msg("assistant", "a3")];
		const r2 = await hooks.beforeProviderPayload?.(hookCtx(second));
		const secondResult = r2?.payload.messages as Record<string, unknown>[];
		expect(callSizes).toEqual([5, 5]);
		expect(secondResult.length).toBe(7);
		// Splice reuses the cached compressed prefix by reference.
		expect(secondResult[0]).toBe(firstResult[0]);
		expect(secondResult[1]).toBe(firstResult[1]);
		expect(secondResult[2]).not.toBe(firstResult[2]);
	});

	test("rewritten history falls back to a full pass", async () => {
		const { gateway, callSizes } = make();
		const hooks = gateway.createHooks(undefined);
		const base = [
			msg("system", "sys"),
			msg("user", "q1"),
			msg("assistant", "a1"),
			msg("user", "q2"),
		];
		await hooks.beforeProviderPayload?.(hookCtx(base));
		const rewritten = [msg("system", "sys-CHANGED"), ...base.slice(1)];
		await hooks.beforeProviderPayload?.(hookCtx(rewritten));
		expect(callSizes).toEqual([4, 4]);
	});

	test("shrunken history falls back to a full pass", async () => {
		const { gateway, callSizes } = make();
		const hooks = gateway.createHooks(undefined);
		const base = [
			msg("system", "sys"),
			msg("user", "q1"),
			msg("assistant", "a1"),
			msg("user", "q2"),
		];
		await hooks.beforeProviderPayload?.(hookCtx(base));
		await hooks.beforeProviderPayload?.(hookCtx(base.slice(0, 2)));
		expect(callSizes).toEqual([4, 2]);
	});

	test("cross-message compression config disables splicing", async () => {
		const { gateway, callSizes } = make({ semantic_dedup_enabled: true });
		const hooks = gateway.createHooks(undefined);
		const base = [
			msg("system", "sys"),
			msg("user", "q1"),
			msg("assistant", "a1"),
			msg("user", "q2"),
		];
		await hooks.beforeProviderPayload?.(hookCtx(base));
		const grown = [...base, msg("user", "q3")];
		await hooks.beforeProviderPayload?.(hookCtx(grown));
		expect(callSizes).toEqual([4, 5]);
	});
});
