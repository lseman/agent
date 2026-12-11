// ── Slash commands: reasoning & EoH ───────────────────────────────────────────

import {
	cmd,
	type SlashCommandContext,
	type SlashCommandDef,
} from "./types.ts";

export function createReasoningCommands(
	ctx: SlashCommandContext,
): SlashCommandDef[] {
	const { localHandlers } = ctx;
	return [
		cmd("/reasoner", "Select reasoning mode", "local", true, {
			category: "reasoning",
			argHint: "<mode>",
			examples: ["/reasoner none", "/reasoner tot", "/reasoner reflexion"],
			subcommands: [
				"list",
				"none",
				"tot",
				"reflexion",
				"ssr",
				"auto-cot",
				"best-of-n",
				"self-consistency",
				"got",
				"cover",
			],
		}),
		cmd(
			"/eoh",
			"Evolve a self-evaluating Python heuristic",
			"local",
			true,
			{
				category: "reasoning",
				argHint: "<heuristic.py> [generations] | status | stop | best | reset",
				examples: [
					"/eoh heuristic.py",
					"/eoh heuristic.py 10",
					"/eoh status",
					"/eoh stop",
				],
				subcommands: ["status", "stop", "best", "reset"],
			},
			(args: string) => String(localHandlers.eoh?.(args) ?? "EoH unavailable."),
		),
	];
}
