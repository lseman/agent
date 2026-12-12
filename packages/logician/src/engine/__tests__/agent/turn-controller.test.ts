import { expect, test } from "bun:test";
import { HarnessTurnController } from "../../agent/lifecycle/turn-controller.ts";

test("waiters settle even when the settlement callback throws", async () => {
	const controller = new HarnessTurnController();
	const task = Promise.withResolvers<void>();
	const failure = new Error("settlement failed");
	const run = controller.run(
		() => task.promise,
		() => {
			throw failure;
		},
	);
	const waiting = controller.wait();
	task.resolve();
	await expect(run).rejects.toBe(failure);
	await waiting;
	await expect(
		controller.run(
			async () => "recovered",
			() => {},
		),
	).resolves.toBe("recovered");
});

test("a turn started at settlement retains its waiters and abort scope", async () => {
	const controller = new HarnessTurnController();
	const firstTask = Promise.withResolvers<void>();
	const secondTask = Promise.withResolvers<void>();
	let second: Promise<void> | undefined;
	let secondSignal: AbortSignal | undefined;
	const first = controller.run(
		() => firstTask.promise,
		() => {
			second = controller.run(
				async signal => {
					secondSignal = signal;
					await secondTask.promise;
				},
				() => {},
			);
		},
	);
	firstTask.resolve();
	await first;
	let settled = false;
	const waiting = controller.wait().then(() => {
		settled = true;
	});
	await Promise.resolve();
	expect(settled).toBe(false);
	controller.abort("stop second turn");
	expect(secondSignal?.aborted).toBe(true);
	secondTask.resolve();
	await second;
	await waiting;
	expect(settled).toBe(true);
});
