import path from "node:path";
import { parseHooksDict } from "../../hooks/config-parser.ts";
import { readJson } from "../plugins/files.ts";

export { hookType, parseHooksDict } from "../../hooks/config-parser.ts";

import type { HookDefinition, HookEventType, LoadedHook } from "./types.ts";

// ── Core functions ────────────────────────────────────────────────────────────

/** Load hooks from a plugin's manifest and hooks directory. */
export async function loadPluginHooks(
	pluginDir: string,
	pluginId: string,
): Promise<LoadedHook[]> {
	const merged: Record<string, HookDefinition[]> = {};
	const manifest = await readPluginManifest(pluginDir);
	await mergeManifestHooks(merged, pluginDir, manifest.hooks);
	const pluginName = await pluginNameFor(pluginDir, pluginId);
	const out: LoadedHook[] = [];
	for (const [eventType, defs] of Object.entries(merged)) {
		for (const definition of defs) {
			out.push({
				id: `${pluginId}:${pluginDir}:${eventType}:${out.length}`,
				sourceFile: definition.sourceFile,
				pluginId,
				pluginName,
				pluginDir,
				eventType: eventType as HookEventType,
				definition,
			});
		}
	}
	return out;
}

export async function readPluginManifest(
	pluginDir: string,
): Promise<Record<string, unknown>> {
	return readJson(path.join(pluginDir, ".claude-plugin", "plugin.json"));
}

export async function mergeManifestHooks(
	merged: Record<string, HookDefinition[]>,
	pluginDir: string,
	hooks: unknown,
): Promise<void> {
	const mergeFrom = (data: unknown, sourceFile: string) => {
		const parsed = parseHooksDict(data);
		for (const definitions of Object.values(parsed)) {
			for (const definition of definitions) definition.sourceFile = sourceFile;
		}
		mergeHooks(merged, parsed);
	};
	if (typeof hooks === "string") {
		const hookPath = path.resolve(pluginDir, hooks);
		const hookJson = await readJson(hookPath);
		mergeFrom(hookJson.hooks || hookJson, hookPath);
		return;
	}
	mergeFrom(hooks, path.join(pluginDir, ".claude-plugin", "plugin.json"));
	try {
		const hookJson = await readJson(
			path.join(pluginDir, "hooks", "hooks.json"),
		);
		mergeFrom(
			hookJson.hooks || hookJson,
			path.join(pluginDir, "hooks", "hooks.json"),
		);
	} catch (_e: unknown) {
		// No hooks directory — that's fine.
	}
}

export function mergeHooks(
	target: Record<string, HookDefinition[]>,
	source: Record<string, HookDefinition[]>,
): void {
	for (const [event, defs] of Object.entries(source))
		target[event] = [...(target[event] || []), ...defs];
}

export async function pluginNameFor(
	pluginDir: string,
	pluginId: string,
): Promise<string> {
	const manifest = await readPluginManifest(pluginDir);
	return typeof manifest.name === "string" && manifest.name
		? manifest.name
		: pluginId.split("@")[0];
}
