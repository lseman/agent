// ── Slash commands: help & info ───────────────────────────────────────────────

import {
	CATEGORY_ORDER,
	cmd,
	groupByCategory,
	type SlashCommandContext,
	type SlashCommandDef,
} from "./types.ts";

function commandUsage(command: SlashCommandDef): string {
	return command.usage && command.usage !== command.command
		? command.usage
		: `${command.command}${command.argHint ? ` ${command.argHint}` : ""}`;
}

export function createHelpCommands(
	ctx: SlashCommandContext,
): SlashCommandDef[] {
	return [
		cmd(
			"/help",
			"Show all available commands",
			"local",
			true,
			{
				category: "help",
				argHint: "[topic]",
				examples: ["/help", "/help session", "/help /theme"],
			},
			args => formatSlashHelp(ctx.allCommands(), args),
		),
		cmd("/?", "Alias for /help", "local", false, { category: "help" }, () =>
			formatSlashHelp(ctx.allCommands(), ""),
		),
	];
}

export function formatSlashHelp(
	commands: SlashCommandDef[],
	topic = "",
): string {
	const normalized = topic.trim().toLowerCase().replace(/^\//, "");
	const categoryMatch = commands.some(
		command => command.category === normalized,
	);
	const exact =
		normalized && (!categoryMatch || topic.trim().startsWith("/"))
			? commands.find(
					command => command.command.toLowerCase() === `/${normalized}`,
				)
			: undefined;
	if (exact) {
		const usage = commandUsage(exact);
		const lines = [usage, exact.description];
		if (exact.subcommands?.length) {
			lines.push("", `Subcommands: ${exact.subcommands.join(", ")}`);
		}
		if (exact.examples?.length) {
			lines.push(
				"",
				"Examples:",
				...exact.examples.map(example => `  ${example}`),
			);
		}
		return lines.join("\n");
	}
	const matches = normalized
		? commands.filter(
				command =>
					command.category === normalized ||
					command.command.slice(1).toLowerCase().includes(normalized) ||
					command.description.toLowerCase().includes(normalized),
			)
		: commands;
	if (matches.length === 0) {
		return `No commands match "${topic.trim()}". Use /help to list everything.`;
	}
	const groups = groupByCategory(matches);
	const lines = [
		`Available commands (${matches.length})`,
		"Type / to browse, ↑/↓ to select, Tab to complete, Enter to run.",
		"Use /help /command for usage and examples, or /help category to browse a group.",
	];
	for (const category of CATEGORY_ORDER) {
		const entries = groups.get(category);
		if (!entries?.length) continue;
		lines.push("", `${category.toUpperCase()}`);
		for (const command of entries) {
			const usage = commandUsage(command);
			lines.push(`  ${usage.padEnd(32)} ${command.description}`);
		}
	}
	return lines.join("\n");
}
