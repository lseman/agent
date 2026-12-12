import { expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry } from "../../engine/index.ts";
import { withFileMutationQueue } from "../../tools/support/mutation-queue.ts";
import { write } from "../../tools/write-file.ts";

test("cancelled file waiters skip mutation without letting successors bypass the owner", async () => {
	const directory = mkdtempSync(join(tmpdir(), "mutation-queue-"));
	const file = join(directory, "file");
	const release = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	const controller = new AbortController();
	const order: string[] = [];
	try {
		const owner = withFileMutationQueue(file, undefined, async () => {
			entered.resolve();
			await release.promise;
			order.push("owner");
		});
		await entered.promise;
		const cancelled = withFileMutationQueue(
			file,
			controller.signal,
			async () => {
				order.push("cancelled");
			},
		);
		const observed = cancelled.catch(error => error);
		await new Promise(resolve => setImmediate(resolve));
		controller.abort(new Error("cancel queued mutation"));
		const next = withFileMutationQueue(file, undefined, async () => {
			order.push("next");
		});
		const unrelated = withFileMutationQueue(
			join(directory, "other"),
			undefined,
			async () => {
				order.push("other");
			},
		);
		await unrelated;
		expect(order).toEqual(["other"]);
		release.resolve();
		await owner;
		expect(await observed).toBe(controller.signal.reason);
		await next;
		expect(order).toEqual(["other", "owner", "next"]);
	} finally {
		release.resolve();
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a cancelled registry write cannot create a file after its queue owner releases", async () => {
	const directory = mkdtempSync(join(tmpdir(), "cancelled-write-"));
	const file = join(directory, "file");
	const release = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	const controller = new AbortController();
	const owner = withFileMutationQueue(file, undefined, async () => {
		entered.resolve();
		await release.promise;
	});
	try {
		await entered.promise;
		const registry = new ToolRegistry({ cache: null, cwd: directory });
		registry.register(write);
		const pending = registry.execute(
			{
				id: "write",
				name: "write",
				arguments: JSON.stringify({ path: "file", content: "must not appear" }),
			},
			{ signal: controller.signal },
		);
		// Allow the write to enter its asynchronous queue registration.
		await new Promise(resolve => setImmediate(resolve));
		controller.abort();
		const result = await pending;
		expect(result.isError).toBe(true);
		release.resolve();
		await owner;
		// A same-file sentinel waits behind the cancelled write's queue slot.
		await withFileMutationQueue(file, undefined, async () => {});
		expect(existsSync(file)).toBe(false);
	} finally {
		release.resolve();
		await owner;
		rmSync(directory, { recursive: true, force: true });
	}
});

for (const suffix of ["new.txt", "missing/nested/new.txt", "existing.txt"]) {
	test(`directory aliases share mutation ownership for ${suffix}`, async () => {
		const directory = mkdtempSync(join(tmpdir(), "mutation-alias-"));
		const target = join(directory, "target");
		const alias = join(directory, "alias");
		mkdirSync(target);
		symlinkSync(target, alias, "dir");
		if (suffix === "existing.txt")
			writeFileSync(join(target, suffix), "original");
		const release = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const order: string[] = [];
		const owner = withFileMutationQueue(
			join(target, suffix),
			undefined,
			async () => {
				entered.resolve();
				await release.promise;
				order.push("owner");
			},
		);
		await entered.promise;
		const waiter = withFileMutationQueue(
			join(alias, suffix),
			undefined,
			async () => {
				order.push("alias");
			},
		);
		try {
			// Registration is ordered; an unrelated sentinel proves alias registration finished.
			await withFileMutationQueue(
				join(directory, "other"),
				undefined,
				async () => {},
			);
			expect(order).toEqual([]);
			release.resolve();
			await Promise.all([owner, waiter]);
			expect(order).toEqual(["owner", "alias"]);
		} finally {
			release.resolve();
			await Promise.allSettled([owner, waiter]);
			rmSync(directory, { recursive: true, force: true });
		}
	});
}

test("native write creates a requested empty file and reports its actual outcome", async () => {
	const directory = mkdtempSync(join(tmpdir(), "empty-write-"));
	try {
		const registry = new ToolRegistry({ cache: null, cwd: directory });
		registry.register(write);
		const result = await registry.execute({
			id: "empty",
			name: "write",
			arguments: JSON.stringify({ path: "empty", content: "" }),
		});
		expect(existsSync(join(directory, "empty"))).toBe(true);
		expect(result.content).toContain("Created");
		expect(result.content).toContain("0 lines, 0 bytes");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
