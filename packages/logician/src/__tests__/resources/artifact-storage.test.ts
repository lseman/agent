import { afterEach, expect, test } from "bun:test";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactManager } from "../../resources/artifact-manager.ts";
import { withArtifactStorage } from "../../resources/artifact-storage.ts";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0))
		await rm(root, { recursive: true, force: true });
});
async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "logician-artifact-quota-"));
	roots.push(root);
	return root;
}

test("artifact admission serializes bytes across sessions and survives reopening", async () => {
	const root = await fixture();
	const limits = { maxBytes: 100, maxFiles: 10 };
	const first = new ArtifactManager(join(root, "a"), limits, root);
	const second = new ArtifactManager(join(root, "b"), limits, root);
	const results = await Promise.allSettled([
		first.save("a".repeat(60), "tool"),
		second.save("b".repeat(60), "tool"),
	]);
	expect(results.filter(result => result.status === "fulfilled")).toHaveLength(
		1,
	);
	expect(results.filter(result => result.status === "rejected")).toHaveLength(
		1,
	);
	const restored = new ArtifactManager(join(root, "c"), limits, root);
	await expect(restored.save("é".repeat(21), "tool")).rejects.toThrow("quota");
	expect(await restored.save("é".repeat(20), "tool")).toBe("0");
});

test("artifact file admission rejects without replacing an existing artifact", async () => {
	const root = await fixture();
	const manager = new ArtifactManager(root, { maxBytes: 100, maxFiles: 1 });
	const id = await manager.save("original", "tool");
	await expect(manager.save("next", "tool")).rejects.toThrow("quota");
	expect(await manager.read(id)).toBe("original");
	expect(await readdir(root)).toEqual(["0.tool.log"]);
});

test("failed copies clean up temporary bytes and leave quota usable", async () => {
	const root = await fixture();
	const source = join(root, "source");
	await mkdir(source);
	const output = join(root, "output");
	const manager = new ArtifactManager(output, {
		maxBytes: 100000,
		maxFiles: 10,
	});
	await expect(manager.saveFile(source, "tool")).rejects.toThrow();
	expect(await readdir(output)).toEqual([]);
	await writeFile(join(root, "file"), "copied");
	const id = await manager.saveFile(join(root, "file"), "tool");
	const saved = await manager.getPath(id);
	if (!saved) throw new Error("Missing saved artifact");
	expect(await readFile(saved, "utf8")).toBe("copied");
});

test("artifact persistence bounds queued writes and recovers after overload", async () => {
	const root = await fixture();
	let release: (() => void) | undefined;
	const gate = new Promise<void>(resolve => {
		release = resolve;
	});
	const operations = Array.from({ length: 16 }, () =>
		withArtifactStorage(root, { maxBytes: 100, maxFiles: 100 }, 0, () => gate),
	);
	try {
		await expect(
			withArtifactStorage(
				root,
				{ maxBytes: 100, maxFiles: 100 },
				0,
				async () => {},
			),
		).rejects.toThrow("queue is full");
	} finally {
		release?.();
		await Promise.all(operations);
	}
	await withArtifactStorage(
		root,
		{ maxBytes: 100, maxFiles: 100 },
		0,
		async () => {},
	);
	await expect(
		withArtifactStorage(
			root,
			{ maxBytes: 128 * 1024 * 1024, maxFiles: 100 },
			64 * 1024 * 1024 + 1,
			async () => {},
		),
	).rejects.toThrow("quota");
});
