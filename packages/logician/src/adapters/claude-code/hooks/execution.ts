import path from "node:path";

import { CancellationScope } from "../../../engine/lifecycle/cancellation-scope.ts";
import { runShellCommand } from "./process.ts";
import {
	emptyHookResult,
	mergeHookResult,
	parseHookResponse,
} from "./protocol.ts";
import type {
	HookCommand,
	HookExecutionOptions,
	HookExecutionResult,
	LoadedHook,
} from "./types.ts";

export async function executeLoadedHook(
	hook: LoadedHook,
	source: string,
	hookInput: string,
	options: HookExecutionOptions = {},
): Promise<HookExecutionResult> {
	const aggregate = emptyHookResult();
	for (const command of hook.definition.hooks) {
		try {
			const result = await executeCommand(
				command,
				hook,
				source,
				hookInput,
				options,
			);
			if (result) mergeHookResult(aggregate, result);
		} catch (error) {
			aggregate.errors.push(
				`${hook.pluginName}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return aggregate;
}

export async function executeCommand(
	command: HookCommand,
	hook: LoadedHook,
	source: string,
	hookInput: string,
	options: HookExecutionOptions,
): Promise<HookExecutionResult | null> {
	if (command.type === "prompt" || command.type === "agent") {
		if (!options.evaluate)
			throw new Error(`${command.type} hook requires a model evaluator`);
		const evaluate = options.evaluate;
		const scope = new CancellationScope({
			operation: `${command.type} hook`,
			parent: options.signal,
			timeoutMs:
				(command.timeout ?? (command.type === "agent" ? 60 : 30)) * 1000,
		});
		const verdict = await scope.run(signal =>
			evaluate(command, hookInput, signal),
		);
		const result = emptyHookResult();
		if (!verdict.ok) {
			const reason = verdict.reason || "Hook check did not pass.";
			if (hook.eventType === "PreToolUse") {
				result.permission_decision = "deny";
				result.permission_reason = reason;
			} else {
				result.decision = "block";
				result.reason = reason;
			}
		}
		return result;
	}
	if (command.type === "http" && command.url) {
		const url = command.url;
		const scope = new CancellationScope({
			operation: `plugin HTTP hook ${source}`,
			parent: options.signal,
			timeoutMs: Math.max(1, command.timeout || 30) * 1000,
		});
		return scope.run(async signal => {
			const response = await fetch(url, {
				method: "POST",
				headers: { "Content-Type": "application/json", ...command.headers },
				body: hookInput,
				signal,
			});
			if (!response.ok)
				throw new Error(`HTTP hook returned ${response.status}`);
			return parseHookResponse(await response.text());
		});
	}
	if (!command.command) return null;
	const timeout = Math.max(
		1,
		command.timeout ||
			(source === "startup"
				? envNumber("LOGICIAN_STARTUP_HOOK_TIMEOUT_MS", 30000) / 1000
				: 30),
	);
	const payload = JSON.parse(hookInput) as Record<string, unknown>;
	const projectDir =
		typeof payload.cwd === "string" ? path.resolve(payload.cwd) : process.cwd();
	const { stdout, stderr, code } = await runShellCommand(command.command, {
		cwd: projectDir,
		signal: options.signal,
		env: {
			...(options.env ?? process.env),
			CLAUDE_PROJECT_DIR: projectDir,
			CLAUDE_PLUGIN_ROOT: hook.pluginDir,
		},
		input: hookInput,
		timeoutMs: timeout * 1000,
	});
	const parsed = parseHookResponse((stdout || stderr || "").trim());
	// Claude Code convention: exit code 2 = blocking error; stderr is the
	// reason fed back to the model.
	if (code === 2) {
		const reason = stderr.trim() || "Blocked by hook.";
		if (hook.eventType === "PreToolUse") {
			parsed.permission_decision = "deny";
			parsed.permission_reason = reason;
		} else if (
			hook.eventType === "UserPromptSubmit" ||
			hook.eventType === "Stop"
		) {
			parsed.decision = "block";
			parsed.reason = reason;
		} else {
			parsed.additional_contexts.push(reason);
		}
	}
	return parsed;
}

export function envNumber(name: string, fallback: number): number {
	const raw = Number(process.env[name] || "");
	return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}
