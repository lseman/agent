import type { Tool } from "../engine/index.ts";

// ── Core tools (top-level, always advertised to the provider) ────────────────

/** Everyday tools advertised immediately; specialized schemas use discovery. */
const CORE_TOOL_NAMES = new Set<string>([
	"glob",
	"read",
	"grep",
	"edit",
	"write",
	"bash",
	"todo",
	"ask",
]);

/**
 * Extract only core tools from a tool array.
 *
 * filterCoreTools(createDefaultTools()).map(tool => tool.name) // ["glob", "read", ...]
 */
export function filterCoreTools(tools: Tool[]): Tool[] {
	return tools.filter(isCoreTool);
}

/** Shared visibility policy for everyday tools, without allocating a tool list. */
export function isCoreTool(tool: Tool): boolean {
	return CORE_TOOL_NAMES.has(tool.name);
}

/**
 * Apply visibility defaults without mutating caller-owned tools.
 * Explicit deferred flags win; already projected tools retain their identity.
 *
 * applyToolVisibility(specializedTool).deferred // true, on a copy
 * applyToolVisibility(readTool) // the same object, unchanged
 */
export function applyToolVisibility(tool: Tool): Tool {
	return !isCoreTool(tool) && tool.deferred === undefined
		? { ...tool, deferred: true }
		: tool;
}
