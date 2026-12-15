import { record as isRecord } from "../../engine/extensions/reducers.ts";
import type { HookCommand, HookDefinition } from "./types.ts";

const stringOrUndefined = (value: unknown): string | undefined =>
	typeof value === "string" ? value : undefined;

/**
 * Parse a `{ event: [{ matcher, hooks: [...] }] }` configuration into definitions.
 * Entries that are not arrays, and events left without any hook, are dropped.
 *
 * parseHooksDict(JSON.parse(text)).PreToolUse?.[0]?.matcher // "Bash"
 */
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
							failurePolicy:
								item.failurePolicy === "block"
									? ("block" as const)
									: ("continue" as const),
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

/** Resolve a hook kind, defaulting to "command" for anything unrecognized. */
export function hookType(value: string): HookCommand["type"] {
	return value === "prompt" || value === "agent" || value === "http"
		? value
		: "command";
}
