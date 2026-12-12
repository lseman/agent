import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stripJsonComments } from "../../../utilities/json-utils.ts";
import {
	type LoadedHook,
	parseHookEventType,
	parseHooksDict,
} from "./index.ts";

/** Load additive Claude user/project/local hooks, retaining source identities. */
export async function loadSettingsHooks(
	cwd: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<{ hooks: LoadedHook[]; disabled: boolean; errors: string[] }> {
	const configDir =
		env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), ".claude");
	const sources = [
		path.join(configDir, "settings.json"),
		path.join(cwd, ".claude", "settings.json"),
		path.join(cwd, ".claude", "settings.local.json"),
	];
	const hooks: LoadedHook[] = [];
	const errors: string[] = [];
	let disabled = false;
	for (const file of new Set(sources.map(source => path.resolve(source)))) {
		let settings: Record<string, unknown>;
		try {
			const parsed: unknown = JSON.parse(
				stripJsonComments(await readFile(file, "utf8")),
			);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
				continue;
			settings = parsed as Record<string, unknown>;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			errors.push(
				`Cannot load Claude hook settings ${file}: ${error instanceof Error ? error.message : String(error)}`,
			);
			continue;
		}
		if (typeof settings.disableAllHooks === "boolean")
			disabled = settings.disableAllHooks;
		for (const [name, definitions] of Object.entries(
			parseHooksDict(settings.hooks),
		)) {
			const eventType = parseHookEventType(name);
			if (!eventType) continue;
			for (const definition of definitions)
				hooks.push({
					pluginId: `settings:${file}`,
					pluginName: file,
					pluginDir: cwd,
					eventType,
					definition,
				});
		}
	}
	return { hooks, disabled, errors };
}
