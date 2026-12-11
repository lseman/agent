// ── Slash commands: display & model settings ─────────────────────────────────

import {
	cmd,
	type SlashCommandContext,
	type SlashCommandDef,
} from "./types.ts";

export function createDisplayCommands(
	ctx: SlashCommandContext,
): SlashCommandDef[] {
	const { localHandlers } = ctx;
	return [
		cmd("/theme", "Select a color theme", "local", true, {
			category: "display",
			argHint: "<theme>",
			examples: ["/theme dark", "/theme github-dark", "/theme light"],
			subcommands: ["list", "dark", "github-dark", "light"],
		}),
		cmd(
			"/model",
			"Open the model selector",
			"local",
			false,
			{ category: "display", examples: ["/model"] },
			() => {
				localHandlers.openModelSelector?.("");
				return undefined;
			},
		),

		cmd(
			"/thinking",
			"Set thinking level",
			"local",
			true,
			{
				category: "display",
				argHint: "<level>",
				examples: ["/thinking off", "/thinking high", "/thinking xhigh"],
				subcommands: ["off", "low", "medium", "high", "xhigh"],
			},
			(args: string) => {
				const level = args.trim().toLowerCase();
				const valid = ["off", "low", "medium", "high", "xhigh"];
				if (valid.includes(level)) {
					localHandlers.setThinking?.(level);
					return `Thinking level: ${level}`;
				}
				return `Valid levels: ${valid.join(", ")}`;
			},
		),
		cmd(
			"/mode",
			"Cycle thinking display mode",
			"local",
			false,
			{ category: "display", examples: ["/mode"] },
			() => {
				localHandlers.cycleThinking?.("");
				return "Thinking mode cycled.";
			},
		),
		cmd(
			"/thinking-steps",
			"Set thinking display mode",
			"local",
			true,
			{
				category: "display",
				argHint: "<mode>",
				examples: ["/thinking-steps collapsed", "/thinking-steps expanded"],
				subcommands: ["collapsed", "summary", "expanded"],
			},
			(args: string) => {
				const mode = args.trim().toLowerCase();
				if (["collapsed", "summary", "expanded"].includes(mode)) {
					localHandlers.setThinkingMode?.(mode);
					return `Thinking display: ${mode}`;
				}
				return "Valid modes: collapsed, summary, expanded";
			},
		),
		cmd(
			"/clear",
			"Clear visible transcript only",
			"local",
			false,
			{ category: "display", examples: ["/clear"] },
			() => {
				localHandlers.clear?.("");
				return "Transcript cleared.";
			},
		),
		cmd(
			"/ask-preview",
			"Preview the interactive ask popup",
			"local",
			false,
			{ category: "display", examples: ["/ask-preview"] },
			() => {
				localHandlers.askPreview?.("");
				return undefined;
			},
		),
	];
}
