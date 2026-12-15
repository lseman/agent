// ── Slash commands: skills & plugins ──────────────────────────────────────────

import {
	cmd,
	type SlashCommandContext,
	type SlashCommandDef,
} from "./types.ts";

export function createSkillsCommands(
	ctx: SlashCommandContext,
): SlashCommandDef[] {
	return [
		cmd(
			"/hooks",
			"Manage hooks and inspect decisions",
			"local",
			true,
			{
				category: "skills",
				argHint:
					"[list|trace|doctor|recipes|example|init|test|enable|disable|compatibility]",
				subcommands: [
					"list",
					"trace",
					"doctor",
					"recipes",
					"example",
					"init",
					"test",
					"compatibility",
					"enable",
					"disable",
				],
			},
			args => ctx.localHandlers.hooks?.(args),
		),
		cmd("/plugins", "Manage installed plugins", "local", true, {
			category: "skills",
			argHint: "[list|install|remove]",
			examples: ["/plugins", "/plugins install my-ext"],
			subcommands: ["list", "install", "remove"],
		}),
		cmd("/mcp", "Manage MCP servers", "local", true, {
			category: "skills",
			argHint: "[list|add|remove]",
			examples: ["/mcp", "/mcp add http://localhost:3000"],
			subcommands: ["list", "add", "remove"],
		}),
	];
}
