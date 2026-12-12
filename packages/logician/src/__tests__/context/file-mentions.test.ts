import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listProjectFiles } from "../../context/file-mentions.ts";

void test("listProjectFiles lists files recursively without directories", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-mentions-"));
	writeFileSync(join(cwd, "top.txt"), "", "utf8");
	mkdirSync(join(cwd, "sub"), { recursive: true });
	writeFileSync(join(cwd, "sub", "nested.txt"), "", "utf8");

	const files = await listProjectFiles(cwd);
	assert.ok(files.includes("top.txt"));
	assert.ok(files.includes("sub/nested.txt"));
	assert.ok(
		!files.some(f => f.endsWith("/")),
		"directories should not be listed",
	);
});

void test("listProjectFiles respects .gitignore", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-mentions-"));
	mkdirSync(join(cwd, ".git"), { recursive: true });
	writeFileSync(join(cwd, ".gitignore"), "ignored.txt\n", "utf8");
	writeFileSync(join(cwd, "ignored.txt"), "", "utf8");
	writeFileSync(join(cwd, "kept.txt"), "", "utf8");

	const files = await listProjectFiles(cwd);
	assert.ok(files.includes("kept.txt"));
	assert.ok(!files.includes("ignored.txt"));
});

void test("file listing cache respects each requested result limit", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-mentions-limit-"));
	try {
		for (const file of ["a.ts", "b.ts", "c.ts"])
			writeFileSync(join(cwd, file), "");
		assert.equal((await listProjectFiles(cwd, 1)).length, 1);
		assert.equal((await listProjectFiles(cwd, 3)).length, 3);
		assert.equal((await listProjectFiles(cwd, 1)).length, 1);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

void test("file listing callers cannot mutate cached results", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-mentions-copy-"));
	try {
		writeFileSync(join(cwd, "real.ts"), "");
		const [first, second] = await Promise.all([
			listProjectFiles(cwd),
			listProjectFiles(cwd),
		]);
		first.splice(0, first.length, "injected.ts");
		assert.deepEqual(second, ["real.ts"]);
		assert.deepEqual(await listProjectFiles(cwd), ["real.ts"]);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

void test("invalid listing limits reject before cache reuse", async () => {
	for (const limit of [0, -1, 0.5, NaN, Infinity]) {
		await assert.rejects(listProjectFiles(process.cwd(), limit), RangeError);
	}
});
