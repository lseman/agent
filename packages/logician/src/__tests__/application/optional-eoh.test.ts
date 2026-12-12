import { expect, test } from "bun:test";
import type { ExtensionAPI, RegisteredCommand } from "../../engine/index.ts";
import { createSlashCommands } from "../../features/commands/slash-commands.ts";
import { createHeuristicEvolutionExtension } from "../../features/eoh/extension.ts";

test("heuristic evolution is absent by default and closes admission on extension unload", async () => {
	expect(
		createSlashCommands({}).some(command => command.command === "/eoh"),
	).toBe(false);
	const commands: RegisteredCommand[] = [];
	const api: Pick<ExtensionAPI, "registerCommand" | "unload"> = {
		registerCommand: command => {
			commands.push(command);
		},
	};
	createHeuristicEvolutionExtension({
		baseUrl: "http://127.0.0.1:1",
		model: "unused",
	})(api);
	expect(commands.map(command => command.name)).toEqual(["eoh"]);
	const ctx = {
		cwd: "/workspace",
		sessionId: "session",
		ui: {
			notify: () => {},
			confirm: async () => false,
			input: async () => undefined,
			select: async () => undefined,
		},
	};
	expect(await commands[0].handler("status", ctx)).toContain("Running: false");
	api.unload?.();
	api.unload?.();
	expect(await commands[0].handler("heuristic.py", ctx)).toContain("unloaded");
});
