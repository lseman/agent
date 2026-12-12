import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry } from "../../engine/index.ts";
import { edit } from "../../tools/edit-file.ts";
import { createReadTool } from "../../tools/read-file.ts";

for (const mode of ["replace", "hashline"] as const) {
	test(`native ${mode} outcomes distinguish successful diagnostic text from edit guards`, async () => {
		const directory = mkdtempSync(join(tmpdir(), "edit-outcomes-"));
		const file = join(directory, "file.txt");
		try {
			writeFileSync(file, "first\nseed\nlast\n");
			writeFileSync(join(directory, "unread.txt"), "seed");
			const registry = new ToolRegistry({ cache: null, cwd: directory });
			registry.registerMany([createReadTool(), edit]);
			let sequence = 0;
			const call = (name: string, args: Record<string, unknown>) =>
				registry.execute({
					id: String(++sequence),
					name,
					arguments: JSON.stringify(args),
				});
			const read = await call("read", { path: "file.txt" });
			const header = read.content.split("\n")[0];
			const result = await call("edit", {
				path: "file.txt",
				...(mode === "replace"
					? {
							edits: [{ oldText: "seed", newText: "Error: traceback example" }],
						}
					: { input: `${header}\nPUT 2.=2:\n+Error: traceback example` }),
			});
			expect(result.content).toContain("Error:");
			expect(result.isError).toBe(false);
			expect(result.details?.mutation).toMatchObject({
				applied: true,
				changed: true,
			});
			const unread = await call("edit", {
				path: "unread.txt",
				edits: [{ oldText: "seed", newText: "changed" }],
			});
			expect(unread.content).toContain("has not been read");
			expect(unread.isError).toBe(true);
			writeFileSync(file, "external change");
			const stale = await call("edit", {
				path: "file.txt",
				edits: [{ oldText: "external change", newText: "overwrite" }],
			});
			expect(stale.content).toContain("modified since");
			expect(stale.isError).toBe(true);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
}
