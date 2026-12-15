import { createHash } from "node:crypto";
import { hookDiagnostics } from "../../engine/hooks/diagnostics.ts";
import type { HookCommand, LoadedHook } from "./types.ts";

/**
 * Describe one hook command as a diagnostics entry, with a stable id derived
 * from the command's content so reloads keep identity across runs.
 */
export function describeHookCommand(
	hook: LoadedHook,
	command: HookCommand,
	index: number,
) {
	const hash = createHash("sha256")
		.update(JSON.stringify(command))
		.digest("hex")
		.slice(0, 12);
	return {
		id: `${hook.id ?? `${hook.pluginId}:${hook.eventType}:${hook.definition.matcher ?? ""}`}:${index}:${hash}`,
		source: hook.sourceFile ?? hook.pluginDir,
		event: hook.originalEvent ?? hook.eventType,
		ecosystem: hook.ecosystem ?? "claude",
		matcher: hook.definition.matcher,
		order: index,
		failurePolicy: command.failurePolicy ?? ("continue" as const),
		timeoutMs: (command.timeout ?? (command.type === "agent" ? 60 : 30)) * 1000,
	};
}

/** Publish every command of every loaded hook to the process-local inventory. */
export function registerLoadedHooks(
	hooks: LoadedHook[],
	scope: string,
	disabled = false,
): void {
	let order = 0;
	const entries = [];
	for (const hook of hooks)
		for (const [index, command] of hook.definition.hooks.entries())
			entries.push({
				...describeHookCommand(hook, command, index),
				order: order++,
				disabledReason: disabled
					? "disabled by configuration"
					: hook.disabledReason,
			});
	hookDiagnostics.synchronize(scope, entries);
}
