import { expect, test } from "bun:test";
import { mapConcurrent } from "./src/pool.ts";

/** Resolve after `ms`, tracking how many tasks are in flight. */
function trackedDelay(ms: number, state: { active: number; peak: number }) {
	return async () => {
		state.active++;
		state.peak = Math.max(state.peak, state.active);
		await new Promise(resolve => setTimeout(resolve, ms));
		state.active--;
	};
}

test("results preserve input order regardless of completion order", async () => {
	const items = [50, 10, 30];
	const results = await mapConcurrent(items, 3, async item => {
		await new Promise(resolve => setTimeout(resolve, item));
		return item * 2;
	});
	expect(results).toEqual([100, 20, 60]);
});

test("never exceeds the concurrency limit", async () => {
	const state = { active: 0, peak: 0 };
	const tick = trackedDelay(5, state);
	const items = Array.from({ length: 12 }, (_, i) => i);
	const results = await mapConcurrent(items, 3, async item => {
		await tick();
		return item;
	});
	expect(results).toEqual(items);
	expect(state.peak).toBeLessThanOrEqual(3);
});

test("limit of 1 runs tasks strictly sequentially", async () => {
	const state = { active: 0, peak: 0 };
	const tick = trackedDelay(2, state);
	await mapConcurrent([1, 2, 3, 4], 1, async item => {
		await tick();
		return item;
	});
	expect(state.peak).toBe(1);
});

test("rejects with the first task error", async () => {
	await expect(
		mapConcurrent([1, 2, 3], 2, async item => {
			if (item === 2) throw new Error("boom");
			await new Promise(resolve => setTimeout(resolve, 5));
			return item;
		}),
	).rejects.toThrow("boom");
});

test("empty input resolves to an empty array", async () => {
	expect(await mapConcurrent([], 4, async item => item)).toEqual([]);
});

test("invalid limits throw", async () => {
	await expect(mapConcurrent([1], 0, async item => item)).rejects.toThrow();
	await expect(mapConcurrent([1], -2, async item => item)).rejects.toThrow();
	await expect(mapConcurrent([1], 1.5, async item => item)).rejects.toThrow();
});

test("every item is processed exactly once", async () => {
	const seen: number[] = [];
	await mapConcurrent([7, 8, 9, 10], 2, async item => {
		seen.push(item);
		return item;
	});
	expect(seen.sort((a, b) => a - b)).toEqual([7, 8, 9, 10]);
});
