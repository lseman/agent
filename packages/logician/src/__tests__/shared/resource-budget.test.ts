import { expect, test } from "bun:test";
import { ResourceBudget } from "../../utilities/resource-budget.ts";
import { OutputAccumulator } from "../../utilities/truncate.ts";

test("resource reservations reject aggregate overflow and release capacity exactly", () => {
	const budget = new ResourceBudget(10, 2);
	budget.reserve(6, 1);
	expect(() => budget.reserve(5, 1)).toThrow("quota");
	budget.reserve(4, 1);
	expect(() => budget.reserve(0, 1)).toThrow("quota");
	budget.release(6, 1);
	expect(budget.usage).toEqual({
		bytes: 4,
		entries: 1,
		maxBytes: 10,
		maxEntries: 2,
	});
	budget.reserve(6, 1);
	expect(() => budget.release(11)).toThrow();
	for (const value of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 1.5])
		expect(() => new ResourceBudget(value, 1)).toThrow();
});

test("capture bytes and files share one budget and artifact transfer releases it", async () => {
	const budget = new ResourceBudget(20, 1);
	const first = new OutputAccumulator({ maxBytes: 1, budget });
	const second = new OutputAccumulator({ maxBytes: 1, budget });
	first.append(Buffer.from("retained"));
	first.finish();
	await first.closeTempFile();
	expect(budget.usage.bytes).toBe(8);
	second.append(Buffer.from("blocked"));
	second.finish();
	await expect(second.closeTempFile()).rejects.toThrow("quota");
	await first.removeTempFile();
	expect(budget.usage.entries).toBe(0);
	expect(budget.usage.bytes).toBe(0);
	const third = new OutputAccumulator({ maxBytes: 1, budget });
	third.append(Buffer.from("again"));
	third.finish();
	await third.closeTempFile();
	await third.removeTempFile();
});

test("aggregate byte exhaustion and per-file quotas fail capture without exceeding storage", async () => {
	const budget = new ResourceBudget(10, 3);
	const first = new OutputAccumulator({ maxBytes: 1, budget });
	const second = new OutputAccumulator({ maxBytes: 1, budget });
	const limited = new OutputAccumulator({
		maxBytes: 1,
		budget,
		maxFileBytes: 2,
	});
	try {
		first.append(Buffer.from("12345678"));
		first.finish();
		await first.closeTempFile();
		second.append(Buffer.from("1234"));
		second.finish();
		await expect(second.closeTempFile()).rejects.toThrow("quota");
		expect(budget.usage.bytes).toBe(8);
		limited.append(Buffer.from("123"));
		limited.finish();
		await expect(limited.closeTempFile()).rejects.toThrow("Capture file quota");
		expect(budget.usage.bytes).toBe(8);
	} finally {
		await first.removeTempFile({ allowIncomplete: true });
		await second.removeTempFile({ allowIncomplete: true });
		await limited.removeTempFile({ allowIncomplete: true });
	}
	expect(budget.usage.bytes).toBe(0);
	expect(budget.usage.entries).toBe(0);
});
