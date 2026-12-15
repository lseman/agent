import { readFile } from "node:fs/promises";
import path from "node:path";
import { executeLoadedHook } from "../../adapters/claude-code/hooks/execution.ts";
import {
	buildHookInput,
	emptyHookResult,
	matcherMatches,
	mergeHookResult,
	parseHookEventType,
} from "../../adapters/claude-code/hooks/protocol.ts";
import { PluginRegistry } from "../../adapters/claude-code/plugins/registry.ts";
import {
	type HookEcosystem,
	hookCompatibility,
	normalizeHookConfig,
	readHookConfig,
} from "../../adapters/hooks/config.ts";
import { describeHookCommand } from "../../adapters/hooks/diagnostics.ts";
import { compatibilityMatcherValue } from "../../adapters/hooks/hermes.ts";
import { record } from "../../engine/extensions/reducers.ts";
import {
	type HookDiagnostic,
	hookDiagnostics,
} from "../../engine/hooks/diagnostics.ts";

import { diagnoseHooks, doctorText } from "./doctor.ts";
import { hookExample } from "./examples.ts";
import { initHook, recipeList } from "./recipes.ts";

export const hooksHelp = `Usage: logician hooks [list|compatibility] [--json]
       logician hooks recipes
       logician hooks init [recipe] [directory]
       logician hooks doctor [--json]
       logician hooks example [event] [--fixture]
       logician hooks test <event> <fixture.json> --extension <file> [--id <id>]
       logician hooks test <event> <fixture.json> [--config <file>] [--ecosystem claude|codex|hermes|logician] [--id <id>]

Run logician hooks example to browse native events and print starter code.
Use /hooks in a live session for active extensions and recent decisions.
The test command runs hook code; it never executes the tool described by the fixture.
For a native factory use: logician hooks test tool_call fixture.json --extension ./hook.ts
Config import paths are relative to .logician/hooks.json. Test --config paths are relative to cwd.
In a running session: /hooks opens the manager. Use /hooks trace [id] [--json] for recent decisions.
Enable/disable applies only to that running process.`;

/** Current hook inventory plus configuration errors, for `doctor` and `/hooks`. */
export async function inspectHooks(cwd: string) {
	const result = await new PluginRegistry().inspectHooks(cwd);
	return { hooks: hookDiagnostics.list(), diagnostics: result.errors };
}

/** Returns display text so the TUI and CLI use the same implementation. */
export async function hooksCommand(
	args: string[],
	cwd: string,
): Promise<string> {
	const action = args[0] === "--json" ? "list" : (args[0] ?? "list");
	if (args.includes("--help") || args.includes("-h")) return hooksHelp;
	if (action === "recipes") return recipeList();
	if (action === "init") return initHook(args.slice(1), cwd);
	if (action === "doctor") {
		const report = diagnoseHooks(await inspectHooks(cwd));
		return args.includes("--json")
			? JSON.stringify(report, null, 2)
			: doctorText(report);
	}
	if (action === "trace") {
		const rows = hookDiagnostics.trace(
			args.slice(1).find(arg => arg !== "--json"),
		);
		if (args.includes("--json")) return JSON.stringify(rows, null, 2);
		return (
			rows
				.map(
					row => `#${row.sequence} ${new Date(row.timestamp).toISOString()} ${row.event} ${row.id}
  ${row.status} ${row.durationMs.toFixed(1)}ms · ${row.decision ?? (row.status === "completed" ? "no decision" : `failure policy ${row.failurePolicy}`)}${row.changedKeys?.length ? ` · keys ${row.changedKeys.join(", ")}` : ""}`,
				)
				.join("\n") ||
			"No recorded executions. Use /hooks trace in a running session."
		);
	}
	if (action === "example") return hookExample(args.slice(1));
	if (action === "compatibility")
		return JSON.stringify(hookCompatibility, null, 2);
	if (action === "enable" || action === "disable") {
		if (!args[1]) throw new Error(`Usage: /hooks ${action} <id>`);
		hookDiagnostics.setEnabled(args[1], action === "enable");
		return `Hook ${action === "enable" ? "enabled" : "disabled"} for this process: ${args[1]}`;
	}
	if (action === "list") {
		const report = await inspectHooks(cwd);
		if (args.includes("--json")) return JSON.stringify(report, null, 2);
		const rows = report.hooks.map(
			hook =>
				`${hook.enabled ? "enabled" : (hook.disabledReason ?? "disabled by user")} ${hook.id}\n  ${hook.ecosystem ?? "logician"} ${hook.event} | source: ${hook.source} | order: ${hook.order} | matcher: ${hook.matcher ?? "*"} | on failure: ${hook.failurePolicy} | deadline: ${hook.timeoutMs ?? 0}ms${hook.last ? `\n  last: ${hook.last.status} ${hook.last.durationMs.toFixed(1)}ms | decision: ${hook.last.decision ?? "none"} | argument keys: ${hook.last.changedKeys?.join(", ") ?? "none"} | context chars: ${hook.last.contextChars ?? 0}` : "\n  not run yet"}`,
		);
		return [
			...(rows.length
				? rows
				: [
						"No hooks loaded. Try logician hooks example or inspect active extensions with /hooks in a session.",
					]),
			...report.diagnostics,
		].join("\n");
	}
	if (action !== "test") throw new Error(hooksHelp);
	if (!args[1] || !args[2]) throw new Error(hooksHelp);
	const fixture: unknown = JSON.parse(
		await readFile(path.resolve(cwd, args[2]), "utf8"),
	);
	if (!record(fixture))
		throw new TypeError("Hook fixture must be a JSON object");
	const option = (name: string) => {
		const index = args.indexOf(name);
		if (index < 0) return undefined;
		const value = args[index + 1];
		if (!value || value.startsWith("--"))
			throw new Error(`${name} requires a value`);
		return value;
	};
	const extension = option("--extension");
	if (extension) {
		const { testNativeHook } = await import("./test-native.ts");
		return testNativeHook(extension, args[1], fixture, cwd, option("--id"));
	}
	const file = option("--config");
	const ecosystem = option("--ecosystem") ?? "logician";
	if (!["logician", "claude", "codex", "hermes"].includes(ecosystem))
		throw new Error(`Unsupported ecosystem: ${ecosystem}`);
	const loaded = file
		? normalizeHookConfig(
				await readHookConfig(path.resolve(cwd, file)),
				ecosystem as HookEcosystem,
				path.resolve(cwd, file),
				cwd,
			)
		: await new PluginRegistry().inspectHooks(cwd);
	if (loaded.errors.length && (file || !option("--id")))
		throw new Error(loaded.errors.join("\n"));
	const event =
		parseHookEventType(args[1]) ??
		loaded.hooks.find(hook => hook.originalEvent === args[1])?.eventType;
	if (!event) throw new Error(`Unsupported fixture event: ${args[1]}`);
	const id = option("--id");
	const matcher = String(
		fixture.matcher_value ??
			fixture.tool_name ??
			fixture.source ??
			fixture.trigger ??
			"",
	);
	const result = emptyHookResult();
	const cursor = hookDiagnostics.cursor;
	const selectedIds = new Set<string>();
	let count = 0;
	for (const hook of loaded.hooks) {
		if (
			hook.eventType !== event ||
			([
				"SessionStart",
				"SessionEnd",
				"PreToolUse",
				"PostToolUse",
				"PostToolUseFailure",
				"PreCompact",
				"PostCompact",
			].includes(event) &&
				!matcherMatches(
					hook.definition.matcher,
					compatibilityMatcherValue(hook, matcher),
				))
		)
			continue;
		const indexed = hook.definition.hooks
			.map((command, index) => ({ command, index }))
			.filter(
				({ command, index }) =>
					!id || describeHookCommand(hook, command, index).id === id,
			);
		for (const { command, index } of indexed)
			selectedIds.add(describeHookCommand(hook, command, index).id);
		const selected = indexed.map(item => item.command);
		if (!selected.length) continue;
		count += selected.length;
		mergeHookResult(
			result,
			await executeLoadedHook(
				{
					...hook,
					commandIndices: indexed.map(item => item.index),
					definition: { ...hook.definition, hooks: selected },
				},
				event,
				buildHookInput(event, {
					...fixture,
					cwd,
					...(result.updated_input ? { tool_input: result.updated_input } : {}),
				}),
			),
		);
	}
	if (!count) throw new Error("No hooks matched the fixture/event/id");
	if (result.errors.length) throw new Error(result.errors.join("\n"));
	return JSON.stringify(
		{
			hook_count: count,
			...result,
			trace: hookDiagnostics
				.trace()
				.filter(row => row.sequence > cursor && selectedIds.has(row.id)),
		},
		null,
		2,
	);
}

/** Flip one hook for this process only; configuration on disk is untouched. */
export function toggleSelectedHook(hook: HookDiagnostic) {
	hookDiagnostics.setEnabled(hook.id, !hook.enabled);
}

/** Run `hook` against `file` and summarize the resulting trace entry. */
export async function testSelectedHook(
	hook: HookDiagnostic,
	file: string,
	cwd: string,
) {
	const target =
		hook.nativeId !== undefined
			? ["--extension", hook.source, "--id", hook.nativeId]
			: ["--id", hook.id];
	const report = JSON.parse(
		await hooksCommand(["test", hook.event, file, ...target], cwd),
	);
	const run = report.trace?.at(-1);
	if (!run) return "Handler did not run. Check the matcher and fixture.";
	return `Fixture · ${run.status} · ${run.decision ?? "no decision"} · ${run.durationMs.toFixed(1)}ms`;
}
