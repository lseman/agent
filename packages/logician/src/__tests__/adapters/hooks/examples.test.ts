import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionResultMap } from "../../../engine/extensions/types.ts";
import { hooksCommand } from "../../../features/hooks/commands.ts";

const expected = {
	tool_call: { block: true, reason: "Use the release workflow." },
	tool_result: { content: "1 test failed\nCheck the first failing assertion." },
	context: {
		messages: [
			{ role: "user", content: "Check the project" },
			{ role: "user", content: "Mention which tests you ran." },
		],
	},
	before_agent_start: {
		systemPrompt: "You are a coding assistant.\nUse Bun for tests.",
	},
	before_provider_request: { timeoutMs: 60000 },
} satisfies ExtensionResultMap;

for (const [event, decision] of Object.entries(expected)) {
	test(`hooks example ${event} produces a working factory and fixture`, async () => {
		const cwd = mkdtempSync(join(tmpdir(), "logician-hook-example-"));
		try {
			expect(await hooksCommand(["example"], cwd)).toContain(event);
			const source = await hooksCommand(["example", event], cwd);
			const fixture = await hooksCommand(["example", event, "--fixture"], cwd);
			writeFileSync(join(cwd, "example.ts"), source);
			const input = join(cwd, "fixture.json");
			writeFileSync(input, fixture);
			const run = async () =>
				JSON.parse(
					await hooksCommand(
						["test", event, "fixture.json", "--extension", "example.ts"],
						cwd,
					),
				).result;
			expect(await run()).toMatchObject(decision);
			if (event === "tool_call") {
				const pass = JSON.parse(fixture);
				pass.input.command = "echo hello";
				writeFileSync(input, JSON.stringify(pass));
				expect(await run()).toBeNull();
			}
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
}
test("examples reject unknown names and misspelled fixture flags", async () => {
	for (const args of [
		["example", "toString"],
		["example", "tool_call", "--fixtures"],
	]) {
		await expect(hooksCommand(args, process.cwd())).rejects.toThrow(
			"Usage: logician hooks example",
		);
	}
});
