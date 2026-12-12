import { describe, expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import {
	CancellationError,
	CancellationScope,
} from "../../lifecycle/cancellation-scope.ts";

describe("CancellationScope", () => {
	test("does not start queued work after synchronous cancellation", async () => {
		const scope = new CancellationScope({ operation: "queued tool" });
		let started = false;
		const pending = scope.run(async () => {
			started = true;
		});
		scope.abort(new Error("cancel before dispatch"));
		await expect(pending).rejects.toThrow("cancel before dispatch");
		expect(started).toBe(false);
	});

	test("concurrent close calls wait for the same cleanup", async () => {
		const scope = new CancellationScope({ operation: "cleanup" });
		let release!: () => void;
		const gate = new Promise<void>(resolve => {
			release = resolve;
		});
		let cleaned = false;
		scope.addCleanup(async () => {
			await gate;
			cleaned = true;
		});
		const first = scope.close();
		let secondFinished = false;
		const second = scope.close().then(() => {
			secondFinished = true;
		});
		await Promise.resolve();
		expect(secondFinished).toBe(false);
		release();
		await Promise.all([first, second]);
		expect(cleaned).toBe(true);
	});
	test("propagates a parent reason and detaches through close", async () => {
		const parent = new AbortController();
		const scope = new CancellationScope({
			operation: "child tool",
			parent: parent.signal,
		});
		const reason = new CancellationError("steered", "steering", "agent turn");
		parent.abort(reason);

		expect(scope.signal.aborted).toBe(true);
		expect(scope.signal.reason).toBe(reason);
		await scope.close();
	});

	test("uses a typed timeout reason", async () => {
		const scope = new CancellationScope({
			operation: "provider",
			timeoutMs: 1,
		});
		await new Promise(resolve => setTimeout(resolve, 5));

		expect(scope.signal.reason).toBeInstanceOf(CancellationError);
		expect(scope.signal.reason.kind).toBe("timeout");
		await scope.close();
	});

	test("runs cleanup once in reverse registration order", async () => {
		const scope = new CancellationScope({ operation: "run" });
		const order: number[] = [];
		scope.addCleanup(() => {
			order.push(1);
		});
		scope.addCleanup(() => {
			order.push(2);
		});

		await scope.close();
		await scope.close();
		expect(order).toEqual([2, 1]);
	});
});

test("invalid cancellation deadlines reject before retaining parent listeners", () => {
	const parent = new AbortController();
	for (const timeoutMs of [
		-1,
		Number.NaN,
		Infinity,
		-Infinity,
		2_147_483_648,
	]) {
		expect(
			() =>
				new CancellationScope({
					operation: "invalid",
					parent: parent.signal,
					timeoutMs,
				}),
		).toThrow(RangeError);
		expect(getEventListeners(parent.signal, "abort")).toHaveLength(0);
	}
});

test("zero disables the deadline and the maximum timer does not overflow into immediate cancellation", async () => {
	for (const timeoutMs of [0, 2_147_483_647]) {
		const parent = new AbortController();
		const scope = new CancellationScope({
			operation: "bounded",
			parent: parent.signal,
			timeoutMs,
		});
		try {
			await Bun.sleep(5);
			expect(scope.signal.aborted).toBe(false);
		} finally {
			await scope.close();
		}
		expect(getEventListeners(parent.signal, "abort")).toHaveLength(0);
	}
});

test("fractional cancellation deadlines round upward and report the effective duration", async () => {
	const scope = new CancellationScope({
		operation: "fractional",
		timeoutMs: 1.2,
	});
	await expect(
		scope.run(async () => new Promise<void>(() => {})),
	).rejects.toThrow("timed out after 2ms");
	expect(scope.signal.reason).toBeInstanceOf(CancellationError);
});
