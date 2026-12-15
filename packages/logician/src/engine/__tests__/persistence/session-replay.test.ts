import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../../persistence/session-store.ts";

test("replay repairs stale metadata and retains a completed tool result exactly once", () => {
	const baseDir = mkdtempSync(join(tmpdir(), "logician-replay-"));
	const open = () => new SessionStore("replay", { baseDir });
	try {
		const store = open();
		const meta = join(store.dirPath, "meta.json");
		store.append({ role: "user", content: "make the edit", timestamp: 1 });
		store.append({
			role: "assistant",
			content: null,
			tool_calls: [{ id: "edit-1", name: "edit", arguments: "{}" }],
			timestamp: 2,
		});
		store.flush();
		const stale = readFileSync(meta);
		store.append({
			role: "tool",
			tool_call_id: "edit-1",
			content: "applied",
			timestamp: 3,
		});
		store.close();
		// Simulate loss of the metadata rename after the journal was synced.
		writeFileSync(meta, stale);
		const recovered = open();
		try {
			assert.equal(recovered.getMeta().messageCount, 3);
			assert.equal(recovered.getPathToRoot().at(-1)?.tool_call_id, "edit-1");
			recovered.append({ role: "assistant", content: "done", timestamp: 4 });
		} finally {
			recovered.close();
		}
		const replay = open();
		try {
			const path = replay.getPathToRoot();
			assert.deepEqual(
				path.map(message => message.content),
				["make the edit", null, "applied", "done"],
			);
			assert.equal(path[1]?.tool_calls?.[0]?.id, path[2]?.tool_call_id);
		} finally {
			replay.close();
		}
	} finally {
		rmSync(baseDir, { recursive: true, force: true });
	}
});
