import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExtensionRunner } from "../../../engine/extensions/runner.ts";
import {
	HookDiagnostics,
	hookDiagnostics,
} from "../../../engine/hooks/diagnostics.ts";
import {
	hooksCommand,
	testSelectedHook,
} from "../../../features/hooks/commands.ts";
import { diagnoseHooks } from "../../../features/hooks/doctor.ts";
import type { ExtensionAPI } from "../../../hooks.ts";

test("typed tool handlers narrow inputs and receive only matching events in order", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "hook-tools-"));
	const runner = new ExtensionRunner({ cwd, sessionId: "live" });
	const file = join(cwd, "sample.ts");
	const factory = (api: ExtensionAPI) => {
		api.beforeTool("read", ({ path }) => ({ block: true, reason: path }));
		api.beforeTool(
			"bash",
			({ command }) => ({ args: { command: command?.toUpperCase() } }),
			{ id: "rewrite" },
		);
		api.beforeTool(
			"bash",
			({ command }) =>
				command === "SECRET" ? { block: true, reason: "denied" } : undefined,
			{ id: "deny" },
		);
		api.afterTool("bash", ({ command }, _ctx, result) => ({
			content: result.content + command,
		}));
	};
	try {
		writeFileSync(file, `export default ${factory.toString()}`);
		await runner.load([{ name: "workflow", source: "path", path: file }]);
		const cursor = hookDiagnostics.cursor;
		const event = {
			toolName: "bash",
			toolCallId: "a",
			input: { command: "secret" },
			context: { sessionId: "live", cwd },
		};
		expect(await runner.emit({ ...event, type: "tool_call" })).toMatchObject({
			block: true,
		});
		const trace = hookDiagnostics
			.trace()
			.filter(e => e.sequence > cursor && e.source === file);
		expect(trace.map(row => row.decision)).toEqual(["rewrite", "block"]);
		expect(trace[0]?.changedKeys).toEqual(["command"]);
		expect(JSON.stringify(trace)).not.toContain("secret");
		expect(
			await runner.emit({
				...event,
				type: "tool_result",
				content: "ok",
				isError: false,
			}),
		).toMatchObject({ content: "oksecret" });
		const entry = hookDiagnostics
			.list()
			.find(e => e.source === file && e.nativeId === "rewrite");
		if (!entry) throw new Error("Missing live hook");
		writeFileSync(join(cwd, "fixture.json"), JSON.stringify(event));
		expect(await testSelectedHook(entry, "fixture.json", cwd)).toContain(
			"rewrite",
		);
		expect(
			hookDiagnostics.list().filter(e => e.source === file && e.enabled),
		).toHaveLength(4);
	} finally {
		runner.destroy();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("doctor explains errors, disabled hooks and mixed policies without running handlers", () => {
	const entry = {
		id: "a",
		source: "settings.json",
		enabled: true,
		event: "PreToolUse",
		order: 0,
		failurePolicy: "continue" as const,
	};
	const result = diagnoseHooks({
		hooks: [
			entry,
			{ ...entry, id: "b", failurePolicy: "block" },
			{ ...entry, id: "c", matcher: "[" },
			{ ...entry, id: "d", enabled: false },
		],
		diagnostics: ["malformed config"],
	});
	expect(result.ok).toBe(false);
	expect(result.errors).toHaveLength(2);
	expect(result.warnings).toHaveLength(2);
});
test("history is bounded and snapshots cannot change the trace", () => {
	const diagnostics = new HookDiagnostics();
	diagnostics.register({
		id: "a",
		event: "context",
		order: 1,
		source: "a",
		failurePolicy: "continue",
	});
	for (let i = 0; i < 110; i++)
		diagnostics.record("a", {
			durationMs: 1,
			status: "completed",
			changedKeys: ["path"],
		});
	const history = diagnostics.trace();
	expect(history).toHaveLength(100);
	history[0]?.changedKeys?.push("edited");
	expect(diagnostics.trace("a")[0]?.changedKeys).toEqual(["path"]);
	expect(history[0]?.sequence).toBe(11);
});
for (const [recipe, event, decision] of [
	["format-json", "tool_call", "rewrite"],
	["notify-write", "tool_result", undefined],
	["verify-tests", "tool_result", "replace"],
	["tool_call", "tool_call", "block"],
] as const) {
	test(`scaffold and run ${recipe}`, async () => {
		const cwd = mkdtempSync(join(tmpdir(), "hook-init-"));
		try {
			await hooksCommand(["init", recipe, "demo"], cwd);
			const file = `demo/${recipe}.ts`;
			const report = JSON.parse(
				await hooksCommand(
					["test", event, "demo/fixture.json", "--extension", file],
					cwd,
				),
			);
			expect(report.trace).toHaveLength(1);
			expect(report.trace[0].decision).toBe(decision);
			if (recipe === "notify-write")
				expect(report.notifications).toEqual(["Wrote notes.md"]);
			writeFileSync(join(cwd, file), "keep");
			await expect(hooksCommand(["init", recipe, "demo"], cwd)).rejects.toThrow(
				"already exists",
			);
			expect(readFileSync(join(cwd, file), "utf8")).toBe("keep");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
}
