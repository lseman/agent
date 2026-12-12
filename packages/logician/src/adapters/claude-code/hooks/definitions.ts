import path from "node:path";
import { readJson } from "../plugins/files.ts";
import { isRecord, stringOrUndefined } from "../shared/validation.ts";
import type {
	HookCommand,
	HookDefinition,
	HookEventType,
	LoadedHook,
} from "./types.ts";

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
	if (typeof hooks === "string") {
		const hookPath = path.resolve(pluginDir, hooks);
		const hookJson = await readJson(hookPath);
		mergeHooks(merged, parseHooksDict(hookJson.hooks || hookJson));
		return;
	}
	mergeHooks(merged, parseHooksDict(hooks));
	try {
		const hookJson = await readJson(
			path.join(pluginDir, "hooks", "hooks.json"),
		);
		mergeHooks(merged, parseHooksDict(hookJson.hooks || hookJson));
	} catch (_e: unknown) {
		// No hooks directory — that's fine.
	}
}

export function parseHooksDict(
	data: unknown,
): Record<string, HookDefinition[]> {
	if (!data || typeof data !== "object" || Array.isArray(data)) return {};
	const out: Record<string, HookDefinition[]> = {};
	for (const [eventName, entries] of Object.entries(
		data as Record<string, unknown>,
	)) {
		if (!Array.isArray(entries)) continue;
		const defs: HookDefinition[] = [];
		for (const entry of entries) {
			if (!entry || typeof entry !== "object") continue;
			const raw = entry as Record<string, unknown>;
			const hooks = Array.isArray(raw.hooks)
				? raw.hooks
						.filter(
							(item): item is Record<string, unknown> =>
								Boolean(item) &&
								typeof item === "object" &&
								!Array.isArray(item),
						)
						.map(item => ({
							type: hookType(String(item.type || "command")),
							command: stringOrUndefined(item.command),
							prompt: stringOrUndefined(item.prompt),
							agent: stringOrUndefined(item.agent),
							model: stringOrUndefined(item.model),
							url: stringOrUndefined(item.url),
							headers: isRecord(item.headers)
								? Object.fromEntries(
										Object.entries(item.headers).map(([k, v]) => [
											k,
											String(v),
										]),
									)
								: undefined,
							timeout:
								typeof item.timeout === "number" ? item.timeout : undefined,
						}))
				: [];
			if (hooks.length)
				defs.push({ matcher: stringOrUndefined(raw.matcher), hooks });
		}
		if (defs.length) out[eventName] = defs;
	}
	return out;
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

export function hookType(value: string): HookCommand["type"] {
	return value === "prompt" || value === "agent" || value === "http"
		? value
		: "command";
}
