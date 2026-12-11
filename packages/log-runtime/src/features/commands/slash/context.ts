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
			"/memory",
			"List or search stored session memories",
			"local",
			true,
			{
				category: "context",
				argHint: "[list | search <query>]",
				examples: ["/memory", "/memory list", "/memory search auth"],
				subcommands: [
					"list",
					"search",
					"obs",
					"stats",
					"tiers",
					"auto-tier",
					"forget",
					"clean",
					"consolidate",
					"context",
					"retention",
				],
			},
			args => localHandlers.memory?.(args),
		),
		cmd(
			"/obs",
			"List or search agent observations",
			"local",
			true,
			{
				category: "context",
				argHint:
					"[list [type] [limit] | search <query> [limit] | stats | sessions | by-session <sid> [limit]]",
				examples: [
					"/obs",
					"/obs list",
					"/obs list file_read 20",
					"/obs search error 10",
					"/obs stats",
					"/obs sessions",
					"/obs by-session sess-abc123 50",
				],
				subcommands: [
					"list",
					"search",
					"stats",
					"sessions",
					"by-session",
					"clean",
				],
			},
			args => localHandlers.obs?.(args),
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
