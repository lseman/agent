import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReadTool } from "../../tools/read-file.ts";
import * as native from "../../utilities/native-addon.ts";
import { hasBeenRead, isStaleSinceRead } from "../../utilities/read-tracker.ts";

for (const outcome of ["changed", "cancelled"] as const) {
	test(`read snapshot publication retains the observed file lifetime (${outcome})`, async () => {
		const directory = mkdtempSync(join(tmpdir(), "read-snapshot-"));
		const file = join(directory, "file.txt");
		writeFileSync(file, "observed content");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const controller = new AbortController();
		let snapshots = 0;
		const store = spyOn(native, "getNativeEditStore").mockImplementation(
			async () => {
				entered.resolve();
				await release.promise;
				return {
					recordSnapshot: () => {
						snapshots++;
						return "abcd";
					},
				} as never;
			},
		);
		const pending = createReadTool().execute(
			{ path: "file.txt" },
			{ cwd: directory, signal: controller.signal },
		);
		try {
			await entered.promise;
			if (outcome === "changed")
				writeFileSync(file, "newer external content with a different size");
			else controller.abort();
			release.resolve();
			const result = await pending;
			if (outcome === "changed") {
				expect(typeof result === "string" ? result : result.content).toContain(
					"observed content",
				);
				expect(hasBeenRead(file)).toBe(true);
				expect(isStaleSinceRead(file)).toBe(true);
				expect(snapshots).toBe(1);
			} else {
				expect(typeof result !== "string" && result.isError).toBe(true);
				expect(hasBeenRead(file)).toBe(false);
				expect(snapshots).toBe(0);
			}
		} finally {
			release.resolve();
			await pending;
			store.mockRestore();
			rmSync(directory, { recursive: true, force: true });
		}
	});
}
