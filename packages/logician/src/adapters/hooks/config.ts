import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { record } from "../../engine/extensions/reducers.ts";
import { parseHooksDict } from "./config-parser.ts";
import { parseHookEventType } from "./protocol.ts";
import type { HookEventType, LoadedHook } from "./types.ts";

export type HookEcosystem = "logician" | "claude" | "codex" | "hermes";

const hermesEvents: Record<string, HookEventType> = {
	pre_tool_call: "PreToolUse",
	post_tool_call: "PostToolUse",
	on_session_start: "SessionStart",
	on_session_end: "SessionEnd",
};

export const hookCompatibility = {
	claude: {
		supported: [
			"SessionStart",
			"SessionEnd",
			"Stop",
			"UserPromptSubmit",
			"PreToolUse",
			"PostToolUse",
			"PostToolUseFailure",
			"PreCompact",
			"PostCompact",
		],
		format: "JSON command/HTTP/prompt/agent hooks",
	},
	codex: {
		supported: [
			"SessionStart",
			"SessionEnd",
			"Stop",
			"UserPromptSubmit",
			"PreToolUse",
			"PostToolUse",
			"PreCompact",
			"PostCompact",
		],
		format: "JSON command hooks; Logician execution semantics",
	},
	hermes: {
		supported: Object.keys(hermesEvents),
		format: "JSON or YAML shell hooks; post_tool_call also observes failures",
	},
	pi: {
		supported: ["tool_call", "tool_result"],
		format: "adaptPiHooks TypeScript factory; text results only",
	},
	"oh-my-pi": {
		supported: ["tool_call", "tool_result"],
		format: "adaptPiHooks TypeScript factory; text results only",
	},
} as const;

/** Normalize foreign configuration once; unsupported behavior is always reported. */
export function normalizeHookConfig(
	data: unknown,
	ecosystem: HookEcosystem,
	file: string,
	_cwd: string,
): { hooks: LoadedHook[]; errors: string[] } {
	const errors: string[] = [];
	const hooks: LoadedHook[] = [];
	if (!record(data) || !record(data.hooks))
		return { hooks, errors: [`${file}: expected a hooks object`] };
	for (const [originalEvent, raw] of Object.entries(data.hooks)) {
		const event =
			ecosystem === "hermes"
				? hermesEvents[originalEvent]
				: parseHookEventType(originalEvent);
		const supported =
			ecosystem === "logician" ||
			(ecosystem === "hermes"
				? Boolean(event)
				: hookCompatibility[ecosystem].supported.some(
						name => name === originalEvent,
					));
		if (!event || !supported) {
			errors.push(`${file}: unsupported ${ecosystem} event ${originalEvent}`);
			continue;
		}
		if (!Array.isArray(raw)) {
			errors.push(`${file}: ${originalEvent} must be an array`);
			continue;
		}
		for (const [groupIndex, value] of raw.entries()) {
			if (!record(value)) {
				errors.push(`${file}: invalid ${originalEvent} entry`);
				continue;
			}
			const group =
				ecosystem === "hermes"
					? { matcher: value.matcher, hooks: [value] }
					: value;
			if (group.matcher !== undefined && typeof group.matcher !== "string") {
				errors.push(`${file}: matcher must be a string`);
				continue;
			}
			if (typeof group.matcher === "string" && group.matcher !== "*") {
				try {
					new RegExp(group.matcher);
				} catch {
					errors.push(`${file}: invalid matcher ${group.matcher}`);
					continue;
				}
			}
			if (!Array.isArray(group.hooks)) {
				errors.push(`${file}: ${originalEvent} entry needs hooks`);
				continue;
			}
			const valid: Record<string, unknown>[] = [];
			for (const command of group.hooks) {
				if (!record(command)) {
					errors.push(`${file}: invalid hook handler`);
					continue;
				}
				const allowed = new Set([
					...(ecosystem === "hermes" ? ["fail_closed", "failClosed"] : []),
					"type",
					"command",
					"prompt",
					"agent",
					"model",
					"url",
					"headers",
					"timeout",
					"failurePolicy",
				]);
				const unknown = Object.keys(command).filter(
					key =>
						!allowed.has(key) && !(ecosystem === "hermes" && key === "matcher"),
				);
				if (unknown.length) {
					errors.push(
						`${file}: unsupported handler fields ${unknown.join(", ")}; handler skipped`,
					);
					continue;
				}
				const type = command.type ?? "command";
				if (
					!["command", "http", "prompt", "agent"].includes(String(type)) ||
					((ecosystem === "codex" || ecosystem === "hermes") &&
						type !== "command")
				) {
					errors.push(
						`${file}: unsupported ${ecosystem} handler type ${String(type)}`,
					);
					continue;
				}
				if (
					command.failurePolicy !== undefined &&
					command.failurePolicy !== "block" &&
					command.failurePolicy !== "continue"
				) {
					errors.push(`${file}: invalid failurePolicy`);
					continue;
				}
				if (
					command.timeout !== undefined &&
					(typeof command.timeout !== "number" ||
						!Number.isFinite(command.timeout) ||
						command.timeout <= 0)
				) {
					errors.push(`${file}: invalid timeout`);
					continue;
				}
				if (
					typeof command[
						String(
							type === "command" ? "command" : type === "http" ? "url" : type,
						)
					] !== "string"
				) {
					errors.push(`${file}: missing ${String(type)} handler body`);
					continue;
				}
				if (ecosystem === "hermes") {
					const failClosed = command.fail_closed ?? command.failClosed;
					if (failClosed !== undefined && typeof failClosed !== "boolean") {
						errors.push(`${file}: fail_closed must be a boolean`);
						continue;
					}
					if (failClosed === true && originalEvent !== "pre_tool_call") {
						errors.push(`${file}: fail_closed only applies to pre_tool_call`);
						continue;
					}
					valid.push({
						...command,
						timeout: Math.min(
							typeof command.timeout === "number" ? command.timeout : 60,
							300,
						),
						failurePolicy:
							failClosed === true ? "block" : command.failurePolicy,
					});
				} else valid.push(command);
			}
			const definitions =
				parseHooksDict({ [event]: [{ ...group, hooks: valid }] })[event] ?? [];
			for (const definition of definitions)
				for (const canonical of ecosystem === "hermes" &&
				originalEvent === "post_tool_call"
					? [event, "PostToolUseFailure" as const]
					: [event])
					hooks.push({
						id: `${file}:${originalEvent}:${canonical}:${groupIndex}`,
						ecosystem,
						originalEvent,
						sourceFile: file,
						pluginId: `hooks:${file}`,
						pluginName: file,
						pluginDir: path.dirname(file),
						eventType: canonical,
						definition,
					});
		}
	}
	return { hooks, errors };
}

/**
 * Read one hook configuration file: YAML by extension, JSON otherwise.
 *
 * await readHookConfig(".codex/hooks.json") // parsed object
 */
export async function readHookConfig(file: string): Promise<unknown> {
	const text = await readFile(file, "utf8");
	return /\.ya?ml$/i.test(file) ? parseYaml(text) : JSON.parse(text);
}

/** Explicit imports avoid unexpectedly activating another agent's configuration. */
export async function loadImportedHooks(
	cwd: string,
): Promise<{ hooks: LoadedHook[]; errors: string[] }> {
	const file = path.join(cwd, ".logician", "hooks.json");
	let data: unknown;
	try {
		data = await readHookConfig(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			return { hooks: [], errors: [] };
		return { hooks: [], errors: [`${file}: ${String(error)}`] };
	}
	if (!record(data))
		return { hooks: [], errors: [`${file}: expected an object`] };
	const result =
		data.hooks === undefined
			? { hooks: [] as LoadedHook[], errors: [] as string[] }
			: normalizeHookConfig(data, "logician", file, cwd);
	if (data.imports !== undefined && !Array.isArray(data.imports))
		result.errors.push(`${file}: imports must be an array`);
	for (const item of Array.isArray(data.imports) ? data.imports : []) {
		if (
			!record(item) ||
			!["claude", "codex", "hermes"].includes(String(item.ecosystem)) ||
			typeof item.path !== "string"
		) {
			result.errors.push(
				`${file}: imports require ecosystem (claude/codex/hermes) and path`,
			);
			continue;
		}
		const importedFile = path.resolve(path.dirname(file), item.path);
		try {
			const imported = normalizeHookConfig(
				await readHookConfig(importedFile),
				item.ecosystem as HookEcosystem,
				importedFile,
				cwd,
			);
			result.hooks.push(...imported.hooks);
			result.errors.push(...imported.errors);
		} catch (error) {
			result.errors.push(`${importedFile}: ${String(error)}`);
		}
	}
	return result;
}
