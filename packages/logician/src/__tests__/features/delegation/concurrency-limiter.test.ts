import { expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import { createSubagentConcurrencyLimiter } from "../../../features/delegation/concurrency-limiter.ts";

test("cancellation after slot admission prevents callback entry and releases capacity", async () => {
	const limiter = createSubagentConcurrencyLimiter(1);
	const controller = new AbortController();
	let entered = false;
	const pending = limiter
		.run(async () => {
			entered = true;
		}, controller.signal)
		.catch(error => error);
	controller.abort();
	expect((await pending).name).toBe("AbortError");
	expect(entered).toBe(false);
	expect(await limiter.run(async () => "next")).toBe("next");
});

test("cancelled queue entries release listeners and preserve FIFO admission", async () => {
	const limiter = createSubagentConcurrencyLimiter(1);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const first = limiter.run(async () => {
		entered.resolve();
		await release.promise;
	});
	await entered.promise;
	const controller = new AbortController();
	const order: number[] = [];
	const cancelled = limiter
		.run(async () => {
			order.push(0);
		}, controller.signal)
		.catch(error => error);
	const next = limiter
		.run(async () => {
			order.push(1);
			throw new Error("work failed");
		})
		.catch(error => error);
	const last = limiter.run(async () => {
		order.push(2);
	});
	controller.abort();
	expect((await cancelled).name).toBe("AbortError");
	expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	release.resolve();
	await first;
	expect((await next).message).toBe("work failed");
	await last;
	expect(order).toEqual([1, 2]);
});
