// ── Slash commands: quit shortcuts ───────────────────────────────────────────

import { cmd, type SlashCommandDef } from "./types.ts";

export function createShortcutsCommands(): SlashCommandDef[] {
	return [
		cmd("/q", "Quick quit", "quit", false, {
			category: "shortcuts",
			examples: ["/q"],
		}),
		cmd("/quit", "Exit TUI", "quit", false, { category: "shortcuts" }),
		cmd("/exit", "Alias for /quit", "quit", false, { category: "shortcuts" }),
	];
}
