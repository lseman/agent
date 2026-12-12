import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry } from "../../engine/index.ts";
import { createReadTool } from "../../tools/read-file.ts";
import { createWriteTool } from "../../tools/write-file.ts";

test("read outcomes distinguish arbitrary error text from actual resource failures", async () => {
	const directory = mkdtempSync(join(tmpdir(), "read-outcomes-"));
	try {
		writeFileSync(
			join(directory, "log.txt"),
			"Error: example failure\nTraceback: documentation\n",
		);
		writeFileSync(join(directory, "binary.bin"), Buffer.from([0, 1, 2]));
		const registry = new ToolRegistry({ cache: null, cwd: directory });
		registry.registerMany([createReadTool(), createWriteTool()]);
		let sequence = 0;
		const call = (name: string, args: Record<string, unknown>) =>
			registry.execute({
				id: String(++sequence),
				name,
				arguments: JSON.stringify(args),
			});
		const read = await call("read", { path: "log.txt" });
		expect(read.content).toContain("Error:");
		expect(read.isError).toBe(false);
		expect((await call("read", { path: "." })).isError).toBe(false);
		for (const args of [
			{ path: "missing" },
			{ path: "binary.bin" },
			{ path: "log.txt", offset: 99 },
		]) {
			expect((await call("read", args)).isError).toBe(true);
		}
		await call("write", {
			path: "file.zip:member",
			content: "Error: example traceback",
		});
		const archive = await call("read", { path: "file.zip:member" });
		expect(archive.content).toContain("Error:");
		expect(archive.isError).toBe(false);
		await call("write", {
			path: "data.sqlite:items",
			content: '{"text":"Error: example"}',
		});
		const row = await call("read", { path: "data.sqlite:items:1" });
		expect(row.content).toContain("Error:");
		expect(row.isError).toBe(false);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
