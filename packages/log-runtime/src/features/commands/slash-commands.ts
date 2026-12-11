// ── Slash command catalog ─────────────────────────────────────────────────────
// Public entry for the slash-command surface. Definitions live in ./slash/,
// one module per popup category; this file aggregates them and re-exports the
// query helpers (help rendering, fuzzy filtering) that consumers import.

import { createAgentCommands } from "./slash/agent.ts";
import { createContextCommands } from "./slash/context.ts";
import { createDisplayCommands } from "./slash/display.ts";
import { createHelpCommands } from "./slash/help.ts";
import { createLoopCommands } from "./slash/loop.ts";
import { createMiscCommands } from "./slash/misc.ts";
import { createPermissionsCommands } from "./slash/permissions.ts";
import { createReasoningCommands } from "./slash/reasoning.ts";
import { createSessionCommands } from "./slash/session.ts";
import { createShortcutsCommands } from "./slash/shortcuts.ts";
import { createSkillsCommands } from "./slash/skills.ts";
import type {
	SlashCommandContext,
	SlashCommandDef,
	SlashLocalHandler,
} from "./slash/types.ts";

export { filterSlashCommands } from "./slash/filter.ts";
export { formatSlashHelp } from "./slash/help.ts";
export type {
	SlashCommandCategory,
	SlashCommandDef,
	SlashCommandSource,
	SlashDispatch,
	SlashLocalHandler,
} from "./slash/types.ts";
export { CATEGORY_ORDER, groupByCategory } from "./slash/types.ts";

/** Build the full builtin catalog. Order follows CATEGORY_ORDER. */
export function createSlashCommands(
	localHandlers: Record<string, SlashLocalHandler>,
): SlashCommandDef[] {
	const context: SlashCommandContext = {
		localHandlers,
		allCommands: () => commands,
	};
	const commands: SlashCommandDef[] = [
		...createHelpCommands(context),
		...createSessionCommands(context),
		...createAgentCommands(context),
		...createContextCommands(context),
		...createSkillsCommands(context),
		...createReasoningCommands(context),
		...createDisplayCommands(context),
		...createPermissionsCommands(context),
		...createShortcutsCommands(),
		...createLoopCommands(context),
		...createMiscCommands(context),
	];
	return commands;
}
