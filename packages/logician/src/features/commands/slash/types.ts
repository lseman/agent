// ── Slash command shared types and spec factory ──────────────────────────────

export type SlashDispatch = "local" | "bridge" | "state" | "quit";
export type SlashCommandSource = "builtin" | "extension" | "skill" | "prompt";
export type SlashCommandCategory =
	| "help"
	| "session"
	| "agent"
	| "context"
	| "skills"
	| "reasoning"
	| "display"
	| "permissions"
	| "shortcuts"
	| "loop"
	| "misc";

/** Category ordering for grouped popup display. */
export const CATEGORY_ORDER: Readonly<SlashCommandCategory[]> = [
	"help",
	"session",
	"agent",
	"context",
	"skills",
	"reasoning",
	"display",
	"permissions",
	"shortcuts",
	"loop",
	"misc",
];

export interface SlashCommandDef {
	command: string;
	usage?: string;
	description: string;
	dispatch: SlashDispatch;
	acceptsArgs: boolean;
	/** One-line argument hint for the popup (e.g. "<number>", "[mode]"). */
	argHint?: string;
	/** Command category for grouped popup display. */
	category?: SlashCommandCategory;
	/** Usage examples (shown in popup when command selected). */
	examples?: string[];
	/** Literal first-level subcommands offered by inline autocomplete. */
	subcommands?: string[];
	/** Source attribution (builtin / extension / skill). */
	source?: SlashCommandSource;
	handler?: (args: string) => string | undefined | Promise<string | undefined>;
	bridgeHandler?: (args: string) => void;
}

export type SlashLocalHandler = (
	args: string,
) => string | undefined | Promise<string | undefined>;

/** Shared dependencies every command-definition module receives. */
export interface SlashCommandContext {
	localHandlers: Record<string, SlashLocalHandler>;
	/** The full aggregated catalog, lazily — used by /help self-reference. */
	allCommands: () => SlashCommandDef[];
}

// ── Command spec factory ──────────────────────────────────────────────────────

export function cmd(
	command: string,
	description: string,
	dispatch: SlashDispatch = "bridge",
	acceptsArgs = false,
	extra?: Partial<SlashCommandDef>,
	handler?: (args: string) => string | undefined | Promise<string | undefined>,
	bridgeHandler?: (args: string) => void,
): SlashCommandDef {
	return {
		command,
		usage: command,
		description,
		dispatch,
		acceptsArgs,
		category: "misc",
		source: "builtin",
		...extra,
		handler,
		bridgeHandler,
	};
}

/** Group commands by category, preserving CATEGORY_ORDER. Only non-empty categories included. */
export function groupByCategory(
	commands: SlashCommandDef[],
): Map<SlashCommandCategory, SlashCommandDef[]> {
	const groups = new Map<SlashCommandCategory, SlashCommandDef[]>();
	for (const cat of CATEGORY_ORDER) groups.set(cat, []);
	for (const command of commands) {
		const cat = command.category ?? "misc";
		groups.get(cat)?.push(command);
	}
	// Remove empty categories
	for (const [cat, entries] of groups) {
		if (entries.length === 0) groups.delete(cat);
	}
	return groups;
}
