// ── Slash commands: notifications, versions, sandbox, settings & toggles ────

import {
	cmd,
	type SlashCommandContext,
	type SlashCommandDef,
} from "./types.ts";

export function createMiscCommands(
	ctx: SlashCommandContext,
): SlashCommandDef[] {
	const { localHandlers } = ctx;
	return [
		cmd(
			"/notifications",
			"Show recent notification history",
			"local",
			false,
			{ category: "misc", examples: ["/notifications"] },
			() =>
				String(localHandlers.notifications?.("") ?? "No notifications yet."),
		),
		cmd(
			"/version",
			"Show TUI and bridge version",
			"local",
			false,
			{ category: "misc" },
			() =>
				String(localHandlers.version?.("") ?? "Logician version unavailable."),
		),

		cmd(
			"/sandbox",
			"Run a command in a Bubblewrap-isolated sandbox (Linux only)",
			"local",
			true,
			{
				category: "misc",
				argHint: "[run <command> | profile <none|code|full> | status]",
				examples: [
					"/sandbox echo hello",
					"/sandbox run echo secure",
					"/sandbox profile code",
					"/sandbox status",
				],
				subcommands: ["status", "profile", "run"],
			},
		),
		cmd(
			"/sandbox-cycle",
			"Cycle the default sandbox mode (off/code/full)",
			"local",
			false,
			{ category: "misc", examples: ["/sandbox-cycle"] },
			() =>
				String(
					localHandlers.cycleSandboxMode?.("") ?? "Sandbox cycle unavailable.",
				),
		),
		cmd(
			"/execution-policy-cycle",
			"Cycle execution policy (autonomous ↔ minimal)",
			"local",
			false,
			{ category: "misc", examples: ["/execution-policy-cycle"] },
			() =>
				String(
					localHandlers.cycleExecutionProfile?.("") ??
						"Execution policy cycle unavailable.",
				),
		),
		cmd(
			"/inference-mode-cycle",
			"Cycle inference mode (thinking/instruct variants)",
			"local",
			false,
			{ category: "misc", examples: ["/inference-mode-cycle"] },
			() =>
				String(
					localHandlers.cycleInferenceMode?.("") ??
						"Inference mode cycle unavailable.",
				),
		),

		cmd(
			"/settings",
			"View or modify runtime settings",
			"local",
			true,
			{
				category: "misc",
				argHint: "[subcommand <value>]",
				examples: [
					"/settings",
					"/settings thinking high",
					"/settings model claude-sonnet-4",
					"/settings model-cycle",
					"/settings temp 0.7",
					"/settings max-tokens 8192",
					"/settings max-iterations 20",
					"/settings loop-detection on",
					"/settings guards on",
					"/settings compaction on",
					"/settings permissions ask",
				],
				subcommands: [
					"thinking",
					"model",
					"model-cycle",
					"temp",
					"max-tokens",
					"max-iterations",
					"loop-detection",
					"guards",
					"compaction",
					"permissions",
				],
			},
			args => {
				return String(
					localHandlers.settings?.(args) ?? "Settings are unavailable.",
				);
			},
		),

		cmd(
			"/rtk",
			"Toggle RTK CLI proxy (compresses bash output 60-90%)",
			"local",
			false,
			{
				category: "misc",
				examples: ["/rtk"],
			},
			() => {
				const state = localHandlers.toggleRtkProxy?.("");
				return state ? "RTK proxy: on" : "RTK proxy: off";
			},
		),
		cmd(
			"/legroom",
			"Toggle Legroom SDK context compression",
			"local",
			false,
			{
				category: "misc",
				examples: ["/legroom"],
			},
			() => {
				const state = localHandlers.toggleLegroom?.("");
				return state ? "Legroom SDK: on" : "Legroom SDK: off";
			},
		),
	];
}
