// ── Slash commands: context & memory ──────────────────────────────────────────

import {
	cmd,
	type SlashCommandContext,
	type SlashCommandDef,
} from "./types.ts";

export function createContextCommands(
	ctx: SlashCommandContext,
): SlashCommandDef[] {
	const { localHandlers } = ctx;
	return [
		cmd(
			"/context",
			"Show session/data context",
			"local",
			false,
			{ category: "context" },
			() => {
				return (
					(localHandlers.getContext?.("") as string | undefined) ||
					"No context available."
				);
			},
		),
		cmd(
			"/compact",
			"Compact history (options: shake, auto, llm, snapcompact)",
			"bridge",
			true,
			{
				category: "context",
			},
		),
		cmd("/fork", "Fork the conversation into a branch", "local", false, {
			category: "context",
			examples: ["/fork"],
		}),
		cmd(
			"/branch-summary",
			"Summarize active branch into parent",
			"local",
			false,
			{ category: "context" },
		),
		cmd("/discard-branch", "Discard the active branch", "local", false, {
			category: "context",
		}),
	];
}
