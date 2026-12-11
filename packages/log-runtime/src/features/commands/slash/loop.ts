// ── Slash commands: loops, goals & autoresearch ──────────────────────────────

import {
	cmd,
	type SlashCommandContext,
	type SlashCommandDef,
} from "./types.ts";

export function createLoopCommands(
	ctx: SlashCommandContext,
): SlashCommandDef[] {
	const { localHandlers } = ctx;
	return [
		cmd("/loop", "Run a prompt repeatedly", "local", true, {
			category: "loop",
			argHint: "<count|duration> <prompt>",
			examples: ["/loop 5m check deploy", "/loop 10 build"],
		}),
		cmd(
			"/auto",
			"Inspect or change bounded automatic continuation",
			"local",
			true,
			{
				category: "loop",
				argHint: "[status|on|off|toggle]",
				subcommands: ["status", "on", "off", "toggle"],
			},
			args => localHandlers.auto?.(args),
		),
		cmd(
			"/goal",
			"Set a completion condition; agent loops until met",
			"local",
			true,
			{
				category: "loop",
				argHint: "[objective | status | pause | resume | clear]",
				subcommands: ["status", "pause", "resume", "clear", "set"],
				examples: [
					"/goal all tests in test/auth pass and lint is clean",
					"/goal implement feature X or stop after 20 turns",
					"/goal",
					"/goal pause",
					"/goal resume",
					"/goal clear",
				],
			},
		),
		cmd(
			"/autoresearch",
			"Start, stop, clear, or export an autonomous experiment loop",
			"local",
			true,
			{
				category: "loop",
				argHint: "[off|clear|export|<goal>]",
				examples: [
					"/autoresearch optimize unit test runtime, monitor correctness",
					"/autoresearch export",
					"/autoresearch off",
					"/autoresearch clear",
				],
				subcommands: ["off", "clear", "export"],
			},
		),
	];
}
