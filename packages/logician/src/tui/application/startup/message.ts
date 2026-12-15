import { clampLineToWidth, visibleWidth } from "../../terminal/core.ts";
import { theme } from "../../terminal/theme.ts";

// Compact session summary rendered verbatim by the transcript banner renderer.

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";

const BANNER_PREFIX = "[Banner]\n";

export interface StartupMessageOptions {
	configPath?: string;
	project: string;
	themeName: string;
}

export function formatStartupMessage(
	state: Record<string, unknown>,
	options: StartupMessageOptions,
): string {
	const pluginCount = Number(state.startup_plugins_loaded || 0);
	const hookCount = Number(state.startup_hooks_loaded || 0);
	const mcpServerCount = Number(state.mcp_servers_loaded || 0);
	const mcpToolCount = Number(state.mcp_tools_loaded || 0);
	const skills = normalizeSkills(state.loaded_skills);
	const contexts = stringList(state.startup_hook_contexts);
	const hookMessages = Array.isArray(state.startup_hook_messages)
		? state.startup_hook_messages
				.map(normalizeStartupHookMessage)
				.filter(item => item.content)
		: [];
	const initialMessage = String(
		state.startup_hook_initial_message || "",
	).trim();
	const errors = stringList(state.startup_hook_errors);
	const mcpErrors = stringList(state.mcp_errors);
	const model = String(state.model || "unknown");
	const agent = String(state.agent_name || "logician");
	const mcpState = state.mcp_loading
		? "MCP loading"
		: state.mcp_deferred
			? "MCP deferred"
			: `MCP ${mcpServerCount}/${mcpToolCount}`;
	const searchEnabled =
		state.web_search_enabled === true ||
		(Array.isArray(state.tools) && state.tools.includes("web_search"));
	const termCols = process.stdout.columns || 80;
	const width = Math.max(1, termCols - 6);
	const accent = theme.fgRaw("accent");
	const muted = theme.fgRaw("muted");
	const err = theme.fgRaw("error");
	const styledLines = (text: string, style: string): string[] =>
		wrapPlain(text, width).map(line => `${style}${line}${RESET}`);
	const name = agent === "logician" ? "Logician" : agent;
	const title = `${theme.fg("accent", "◆")} ${theme.fg("header", BOLD + name)}`;
	const workspace = process.cwd().split(/[\\/]/).filter(Boolean).at(-1);
	const meta = [
		workspace,
		options.project === "-" || options.project === workspace
			? ""
			: options.project,
		`${options.themeName} theme`,
	].filter(Boolean);
	const integrations = [
		pluginCount && `${pluginCount} plugin${pluginCount === 1 ? "" : "s"}`,
		skills.length && `${skills.length} skill${skills.length === 1 ? "" : "s"}`,
		hookCount && `${hookCount} hook${hookCount === 1 ? "" : "s"}`,
		(state.mcp_loading ||
			state.mcp_deferred ||
			mcpServerCount ||
			mcpToolCount) &&
			mcpState,
		searchEnabled && "web search",
	].filter(Boolean);
	const heading = `${title}  ${theme.fg("dim", "·")}  ${theme.fg("muted", model)}`;
	const out = [
		visibleWidth(heading) <= width ? heading : title,
		...(visibleWidth(heading) > width
			? styledLines(model, muted).map(line => `  ${line}`)
			: []),
		...styledLines(meta.join("  ·  "), muted).map(line => `  ${line}`),
	];
	if (integrations.length)
		out.push(
			...styledLines(integrations.join(" · "), muted).map(line => `  ${line}`),
		);
	// Large catalogs stay in slash completion instead of filling the first screen.
	if (skills.length > 0 && skills.length <= 4) {
		const names = skills.map(skill => `/${skill.slashName}`).join("  ");
		if (visibleWidth(names) <= width) out.push(`  ${theme.fg("dim", names)}`);
	}
	out.push("", ...startupShortcuts(width));
	for (const notice of [...errors, ...mcpErrors]) {
		out.push(...styledLines(`Notice: ${notice}`, err));
	}

	if (initialMessage) {
		out.push(
			"",
			...wrapPlain(initialMessage, width).map(l => `${muted}${l}${RESET}`),
		);
	}
	const messageBlocks = hookMessages.length
		? hookMessages
		: contexts.map((content, i) => ({
				title: `Startup hook ${i + 1}`,
				content,
			}));
	for (const block of messageBlocks) {
		out.push(
			"",
			`${accent}${BOLD}${block.title}${RESET}`,
			...wrapPlain(block.content, width).map(l => `${muted}${l}${RESET}`),
		);
	}

	return BANNER_PREFIX + out.join("\n");
}

/** Fit each shortcut as a unit so a key never wraps away from its action. */
function startupShortcuts(width: number): string[] {
	const rows: string[] = [];
	for (const group of [
		[
			["/", "commands"],
			["@", "files"],
			["!", "bash"],
			["$", "Python"],
		],
		[
			["/sessions", "resume"],
			["/help", "keys"],
			["Ctrl+P", "act/plan"],
			["Ctrl+M", "inference"],
		],
	]) {
		let row = "";
		for (const [key, label] of group) {
			const item = `${theme.fg("accent", BOLD + key)} ${theme.fg("muted", label)}`;
			if (row && visibleWidth(row) + 3 + visibleWidth(item) > width) {
				rows.push(`  ${row}`);
				row = "";
			}
			row += (row ? "   " : "") + clampLineToWidth(item, width) + RESET;
		}
		rows.push(`  ${row}`);
	}
	return rows;
}

/** Naive word wrap for plain (unstyled) text. */
function wrapPlain(text: string, width: number): string[] {
	const result: string[] = [];
	for (const rawLine of text.split("\n")) {
		if (rawLine.trim() === "") {
			result.push("");
			continue;
		}
		let current = "";
		for (const word of rawLine.split(/\s+/)) {
			if (current === "") {
				current = word;
			} else if (visibleWidth(`${current} ${word}`) <= width) {
				current += ` ${word}`;
			} else {
				result.push(current);
				current = word;
			}
		}
		if (current) result.push(current);
	}
	return result;
}

function stringList(value: unknown): string[] {
	return Array.isArray(value)
		? value.map(item => String(item || "").trim()).filter(Boolean)
		: [];
}

function normalizeSkills(value: unknown): Array<{
	slashName: string;
	description: string;
}> {
	if (!Array.isArray(value)) return [];
	return value
		.map(item => {
			if (!item || typeof item !== "object") return null;
			const skill = item as Record<string, unknown>;
			const slashName = String(skill.slash_name || skill.name || "").trim();
			const description = String(skill.description || "").trim();
			return slashName ? { slashName, description } : null;
		})
		.filter(
			(item): item is { slashName: string; description: string } =>
				item !== null,
		);
}

function normalizeStartupHookMessage(item: unknown): {
	title: string;
	content: string;
} {
	if (!item || typeof item !== "object") {
		return { title: "Startup hook", content: String(item || "").trim() };
	}
	const raw = item as Record<string, unknown>;
	const pluginName = String(raw.plugin_name || "").trim();
	const pluginId = String(raw.plugin_id || "").trim();
	const matcher = String(raw.matcher || "").trim();
	const label = pluginName || pluginId || "Startup hook";
	const suffix =
		pluginName && pluginId && pluginName !== pluginId ? ` (${pluginId})` : "";
	const matcherText = matcher && matcher !== "*" ? ` · ${matcher}` : "";
	return {
		title: `${label}${suffix}${matcherText}`,
		content: String(raw.content || "").trim(),
	};
}
