import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	readBoundedFile,
	readBoundedTextFile,
} from "../../resources/bounded-text-file.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
function fixture(content: string) {
	const root = mkdtempSync(join(tmpdir(), "logician-bounded-text-"));
	roots.push(root);
	const file = join(root, "capture.log");
	writeFileSync(file, content);
	return file;
}

test("bounded reads preserve UTF-8 across chunks and exact inclusive line selection", async () => {
	const content = `${"x".repeat(65535)}🙂\nsecond\nthird\nfourth`;
	const file = fixture(content);
	expect(await readBoundedTextFile(file, 100000)).toBe(content);
	expect(await readBoundedTextFile(file, 20, { offset: 1, limit: 2 })).toBe(
		"second\nthird",
	);
	expect(await readBoundedTextFile(file, 20, { offset: 2 })).toBe(
		"third\nfourth",
	);
});

test("line selection skips huge lines without retaining them and bounds selected lines", async () => {
	const file = fixture(`${"x".repeat(2 * 1024 * 1024)}\nselected\nlast`);
	expect(await readBoundedTextFile(file, 16, { offset: 1, limit: 1 })).toBe(
		"selected",
	);
	await expect(readBoundedTextFile(file, 16)).rejects.toThrow("exceeds");
	await expect(readBoundedTextFile(file, 16, { limit: 1 })).rejects.toThrow(
		"exceeds",
	);
});

test("newline-dense selections stay bounded and empty ranges return empty text", async () => {
	const file = fixture("\n".repeat(100000));
	expect(await readBoundedTextFile(file, 100000)).toHaveLength(100000);
	expect(await readBoundedTextFile(file, 16, { offset: 99990, limit: 5 })).toBe(
		"\n\n\n\n",
	);
	expect(await readBoundedTextFile(file, 16, { limit: 0 })).toBe("");
	await expect(readBoundedTextFile(file, 16, { limit: -1 })).rejects.toThrow(
		"safe integers",
	);
});

test("bounded reads honor cancellation", async () => {
	const file = fixture("text");
	const controller = new AbortController();
	controller.abort(new Error("cancelled fixture"));
	await expect(
		readBoundedTextFile(file, 16, undefined, controller.signal),
	).rejects.toThrow("cancelled fixture");
});

test("bounded file reads preserve raw bytes and reject oversized files", async () => {
	const file = fixture("placeholder");
	const original = Buffer.from([0xff, 0xc0, 0, 1]);
	writeFileSync(file, original);
	expect(await readBoundedFile(file, 4)).toEqual(original);
	await expect(readBoundedFile(file, 3)).rejects.toThrow("File exceeds");
});
