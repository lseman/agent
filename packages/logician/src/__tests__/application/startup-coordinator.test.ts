import { describe, expect, test } from "bun:test";
import { RuntimeStartupCoordinator } from "../../application/lifecycle/startup-coordinator.ts";

describe("RuntimeStartupCoordinator", () => {
	test("joins concurrent callers onto one initialization", async () => {
		let calls = 0;
		let release!: () => void;
		const startup = new RuntimeStartupCoordinator(async () => {
			calls++;
			await new Promise<void>(resolve => {
				release = resolve;
			});
		});
		const first = startup.ensure("first");
		const second = startup.ensure("second");
		await Promise.resolve();
		expect(calls).toBe(1);
		release();
		await Promise.all([first, second]);
		await startup.ensure("third");
		expect(calls).toBe(1);
	});

	test("allows retry after failed initialization", async () => {
		let calls = 0;
		const startup = new RuntimeStartupCoordinator(async () => {
			if (++calls === 1) throw new Error("not ready");
		});

		await expect(startup.ensure()).rejects.toThrow("not ready");
		await startup.ensure();
		expect(calls).toBe(2);
	});

	test("reset prevents stale in-flight completion from marking startup ready", async () => {
		let calls = 0;
		let release!: () => void;
		const startup = new RuntimeStartupCoordinator(async () => {
			calls++;
			await new Promise<void>(resolve => {
				release = resolve;
			});
		});
		const stale = startup.ensure();
		await Promise.resolve();
		startup.reset();
		release();
		await stale;

		const current = startup.ensure();
		await Promise.resolve();
		expect(calls).toBe(2);
		release();
		await current;
	});
});

test("startup reset aborts the superseded owner's signal", async () => {
	const signals: AbortSignal[] = [];
	const startup = new RuntimeStartupCoordinator(async (_source, signal) => {
		signals.push(signal);
	});
	await startup.ensure();
	startup.reset();
	expect(signals[0].aborted).toBe(true);
	await startup.ensure();
	expect(signals[1].aborted).toBe(false);
	expect(signals[1]).not.toBe(signals[0]);
});

test("reset releases old startup waiters before an uncooperative initializer settles", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let calls = 0;
	const startup = new RuntimeStartupCoordinator(async () => {
		if (++calls === 1) {
			entered.resolve();
			await release.promise;
		}
	});
	const first = startup.ensure();
	const joined = startup.ensure();
	try {
		await entered.promise;
		startup.reset();
		const settled = await Promise.race([
			Promise.all([first, joined]).then(() => true),
			Bun.sleep(100).then(() => false),
		]);
		expect(settled).toBe(true);
		await startup.ensure();
		expect(calls).toBe(2);
		release.resolve();
		await Bun.sleep(0);
		await startup.ensure();
		expect(calls).toBe(2);
	} finally {
		release.resolve();
		await Promise.all([first, joined]);
	}
});
