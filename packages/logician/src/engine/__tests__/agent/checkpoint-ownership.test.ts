import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession } from "../../agent/agent-session.ts";
import type { Tool } from "../../contracts/messages.ts";
import { FakeBackend, textResponse } from "../fake-backend.ts";

test("interleaved sessions rewind only their own files and clearing one preserves the other", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-checkpoint-owners-"));
	try {
		writeFileSync(join(cwd, "a"), "a-before");
		writeFileSync(join(cwd, "b"), "b-before");
		const write: Tool = {
			name: "write",
			description: "Write a fixture",
			parameters: { type: "object", properties: {} },
			execute: async args => {
				writeFileSync(join(cwd, String(args.path)), String(args.content));
				return "written";
			},
		};
		const edit = (path: string, content: string) => () => ({
			content: "",
			toolCalls: [
				{
					id: `${path}-${content}`,
					name: "write",
					arguments: JSON.stringify({ path, content }),
				},
			],
			stopReason: "stop" as const,
		});
		const session = (backend: FakeBackend) =>
			new AgentSession({
				backend,
				cwd,
				maxIterations: 5,
				config: {
					baseUrl: "http://fake",
					model: "fake",
					cwd,
					executionProfile: "minimal",
					runtimeHooksEnabled: false,
					proactiveCompactionEnabled: false,
					tools: [write],
				},
			});
		const first = session(
			new FakeBackend([
				edit("a", "a-after"),
				() => textResponse("done"),
				edit("a", "a-again"),
				() => textResponse("done"),
			]),
		);
		const second = session(
			new FakeBackend([edit("b", "b-after"), () => textResponse("done")]),
		);
		await first.prompt("change a");
		await second.prompt("change b");
		assert.equal(first.rewind()?.filesRestored, 1);
		assert.equal(readFileSync(join(cwd, "a"), "utf8"), "a-before");
		assert.equal(readFileSync(join(cwd, "b"), "utf8"), "b-after");
		assert.equal(second.rewind()?.filesRestored, 1);
		assert.equal(readFileSync(join(cwd, "b"), "utf8"), "b-before");
		await first.prompt("change a again");
		second.clearHistory();
		assert.equal(first.rewind()?.filesRestored, 1);
		assert.equal(readFileSync(join(cwd, "a"), "utf8"), "a-before");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
