// ── Slash commands: session management ────────────────────────────────────────

import {
	cmd,
	type SlashCommandContext,
	type SlashCommandDef,
} from "./types.ts";

export function createSessionCommands(
	ctx: SlashCommandContext,
): SlashCommandDef[] {
	const { localHandlers } = ctx;
	return [
		cmd("/new", "Start a new session", "bridge", false, {
			category: "session",
		}),
		cmd(
			"/sessions",
			"List or clean sessions in the current folder",
			"local",
			true,
			{
				category: "session",
				argHint: "[clean]",
				examples: ["/sessions", "/sessions clean"],
			},
			args => {
				if (!args.trim()) return undefined;
				return String(
					localHandlers.sessions?.(args) ?? "Session cleanup unavailable.",
				);
			},
		),
		cmd("/save", "Save current session", "local", false, {
			category: "session",
		}),

		cmd("/rename", "Rename current session", "local", true, {
			category: "session",
			argHint: "<name>",
			examples: ["/rename My analysis"],
		}),
		cmd(
			"/name",
			"Set short human name on current session",
			"local",
			true,
			{
				category: "session",
				argHint: "<name>",
				examples: ["/name my-debug-run"],
			},
			(...args) =>
				String(localHandlers.nameSession?.(...args) ?? "No active session."),
		),
		cmd(
			"/bookmark",
			"Add a label/bookmark to current position",
			"local",
			true,
			{
				category: "session",
				argHint: "<label> [note]",
				examples: ["/bookmark breakthrough found the root cause"],
			},
			(...args) =>
				String(localHandlers.bookmark?.(...args) ?? "No active session."),
		),
		cmd(
			"/bookmarks",
			"List bookmarks in current session",
			"local",
			false,
			{ category: "session" },
			() => String(localHandlers.listBookmarks?.("") ?? "No bookmarks."),
		),
		cmd(
			"/session",
			"Open the interactive session manager",
			"local",
			false,
			{ category: "session", examples: ["/session"] },
			() => {
				localHandlers.openSessionManager?.("");
				return undefined;
			},
		),
	];
}
