// ── Slash commands: permissions & plan mode ──────────────────────────────────

import {
	cmd,
	type SlashCommandContext,
	type SlashCommandDef,
} from "./types.ts";

export function createPermissionsCommands(
	ctx: SlashCommandContext,
): SlashCommandDef[] {
	const { localHandlers } = ctx;
	return [
		cmd(
			"/permissions",
			"Set permission mode",
			"local",
			true,
			{
				category: "permissions",
				argHint: "<mode>",
				examples: ["/permissions acceptAll", "/permissions ask"],
				subcommands: ["acceptAll", "acceptEdits", "ask", "plan"],
			},
			(args: string) => {
				const valid = ["acceptAll", "acceptEdits", "ask", "plan"];
				const mode = valid.find(
					m => m.toLowerCase() === args.trim().toLowerCase(),
				);
				if (mode) {
					localHandlers.setPermissionMode?.(mode);
					return `Permission mode: ${mode}`;
				}
				return `Valid modes: ${valid.join(", ")} (current: ${
					localHandlers.getPermissionMode?.("") ?? "acceptEdits"
				})`;
			},
		),
		cmd(
			"/plan",
			"Toggle plan mode",
			"local",
			false,
			{ category: "permissions", examples: ["/plan"] },
			() =>
				String(localHandlers.togglePlanMode?.("") ?? "Plan mode unavailable"),
		),
		cmd(
			"/rewind",
			"Rewind to previous checkpoint",
			"local",
			false,
			{ category: "permissions", examples: ["/rewind"] },
			() => String(localHandlers.rewind?.("") ?? "Nothing to rewind."),
		),
	];
}
