import { test } from "bun:test";
import assert from "node:assert/strict";
import { runShellCommand } from "../../../adapters/claude-code/hooks/index.ts";
import { CancellationError } from "../../../engine/index.ts";

void test("plugin shell deadlines use the shared cancellation module", async () => {
	await assert.rejects(
		runShellCommand(
			`exec ${process.execPath} -e "setTimeout(() => {}, 10000)"`,
			{
				cwd: process.cwd(),
				env: process.env,
				input: "",
				timeoutMs: 10,
			},
		),
		(error: unknown) =>
			error instanceof CancellationError && error.kind === "timeout",
	);
});
