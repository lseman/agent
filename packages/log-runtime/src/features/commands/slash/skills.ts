// ── Slash commands: skills & plugins ──────────────────────────────────────────

import {
	cmd,
	type SlashCommandContext,
	type SlashCommandDef,
} from "./types.ts";

export function createSkillsCommands(
	_ctx: SlashCommandContext,
): SlashCommandDef[] {
	return [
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
