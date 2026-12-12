import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry } from "../../engine/index.ts";
import { createWriteTool } from "../../tools/write-file.ts";

function writer(cwd: string) {
	const registry = new ToolRegistry({ cache: null, cwd });
	registry.register(createWriteTool());
	let sequence = 0;
	return (args: Record<string, unknown>) =>
		registry.execute({
			id: String(++sequence),
			name: "write",
			arguments: JSON.stringify(args),
		});
}

test("native file write outcomes distinguish failure text in content from actual guards", async () => {
	const directory = mkdtempSync(join(tmpdir(), "write-outcomes-"));
	try {
		const write = writer(directory);
		expect((await write({ path: "file.txt", content: "seed" })).isError).toBe(
			false,
		);
		const success = await write({
			path: "file.txt",
			content: "Error: example traceback and failure text",
		});
		expect(success.content).toContain("Error:");
		expect(success.isError).toBe(false);
		expect(
			(
				await write({
					path: "file.txt",
					content: "Error: example traceback and failure text",
				})
			).isError,
		).toBe(false);
		expect(
			(await write({ path: "file.txt", content: " suffix", append: true }))
				.isError,
		).toBe(false);
		writeFileSync(join(directory, "unread.txt"), "unseen");
		const unread = await write({ path: "unread.txt", content: "replacement" });
		expect(unread.content).toContain("has not been read");
		expect(unread.isError).toBe(true);
		writeFileSync(join(directory, "file.txt"), "external change");
		const stale = await write({ path: "file.txt", content: "replacement" });
		expect(stale.content).toContain("modified since");
		expect(stale.isError).toBe(true);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("archive and SQLite write results carry explicit success and failure status", async () => {
	const directory = mkdtempSync(join(tmpdir(), "structured-outcomes-"));
	try {
		const write = writer(directory);
		expect(
			(await write({ path: "file.zip:member", content: "Error: content" }))
				.isError,
		).toBe(false);
		expect(
			(
				await write({
					path: "file.zip:member",
					content: "suffix",
					append: true,
				})
			).isError,
		).toBe(true);
		expect(
			(
				await write({
					path: "data.sqlite:items",
					content: '{"label":"Error: text"}',
				})
			).isError,
		).toBe(false);
		expect(
			(await write({ path: "data.sqlite:items", content: "invalid JSON" }))
				.isError,
		).toBe(true);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
