// ── Transcript general tool rendering ───────────────────────────────────────
// Renders a single tool execution row (header + collapsed preview + expanded
// details), tool-result sanitization, and the shared low-level content-block
// helpers (diff/terminal/preview/mcp/permission blocks) used by both the
// per-tool-type detail renderers and the subagent renderers.

import type { ToolExecution } from "../../../../persistence/index.ts";
import {
	BOLD,
	clampLineToWidth,
	DIM,
	RESET,
	visibleWidth,
} from "../../../terminal/core.ts";
import type { ThemeColor } from "../../../terminal/theme.ts";

const ESC = "\u001b";

import { theme } from "../../../terminal/theme.ts";
import {
	sanitizeTerminalText,
	sanitizeTerminalValue,
} from "../../terminal-sanitize.ts";
import { detectLanguage } from "../file-language.ts";
import { wrapText } from "../layout.ts";
import {
	compactText,
	extractPostEditDiagnostics,
	formatDurationMs,
	hyperlinkedFilePath,
	isPermissionRejection,
	type PostEditDiagnosticBlock,
	parseJsonMaybe,
	streamedStringArg,
	streamedStringArgLive,
	stringArg,
	stripInternalHookGuidance,
} from "../text-utils.ts";
import { truncateText, withTruncationMarker } from "./content.ts";
import { renderCodeDiff } from "./diff.ts";
import type { RenderCtx, SanitizedStringCache } from "./tool-context.ts";

export type { RenderCtx, SanitizedToolCache } from "./tool-context.ts";

// ── Helper registry for tool detail renderers ────────────────────────────────
// Must be declared before collapsedToolPreview / toolDetailLines so the
// runtime can reference it without a circular init-order dependency.
const toolDetailHelpers: ToolDetailHelpers = {
	detailSection,
	detailSectionFile,
	previewBlock,
	renderDiffBlock,
	renderMcpResultBlocks,
	renderTerminalBlock,
	writeFileContent,
};

// ── Box-drawing characters for card-style tool blocks ───────────────────────
const BOX = {
	tl: "┌",
	horiz: "─",
	tr: "┐",
	vert: "│",
	bl: "└",
	br: "┘",
	teeLeft: "├",
	teeRight: "┤",
} as const;

// ── Simple vs block tool classification ──────────────────────────────────────
// Simple tools render as a compact one-liner; block tools use the card-style
// box.  The classification is intentional: read/grep/glob/ask/web_search etc.
// carry low visual density and benefit from a dense list view, whereas bash,
// write, edit, eval, subagents, and MCP calls carry structured data that
// benefits from the card layout.
const SIMPLE_TOOL_NAMES = new Set([
	// File / directory introspection
	"read",
	"ls",
	"tree",
	"file",
	"which",
	// Search
	"rg_search",
	"glob",
	"grep",
	// Q&A
	"ask",
	"web_search",
	// Process / shell utilities
	"ps",
	"wc",
	"sort",
	"uniq",
	"sed",
	"awk",
	"base64",
	"jq",
	"diff",
	"kill_child_process",
	// File ops (pure metadata, no content preview needed)
	"touch",
	"mkdir",
	"rm",
	"mv",
	"cp",
	"chmod",
	// Other simple read-only / query tools
	"cat",
	"head",
	"tail",
	"md5sum",
	"sha1sum",
	"sha224sum",
	"sha256sum",
	"sha384sum",
	"sha512sum",
	"b2sum",
	// Internal harness tools
	"env",
]);

function isSimpleTool(toolName: string, simpleTools?: string[]): boolean {
	return SIMPLE_TOOL_NAMES.has(toolName) || !!simpleTools?.includes(toolName);
}

/** Expanded details and nested activity retain a frame. Compact rows start at the header. */
export function hasToolFrame(
	name: string,
	expanded: boolean,
	simpleTools?: string[],
): boolean {
	return (
		(expanded || name === "spawn_agent" || name === "spawn_agents") &&
		!isSimpleTool(name, simpleTools)
	);
}

import {
	renderSubagentBatchActivityTail,
	renderSubagentBatchCollapsed,
	renderSubagentDetails,
} from "./subagent.ts";
import {
	renderBashDetails,
	renderEditDetails,
	renderEvalDetails,
	renderFileDiffDetails,
	renderLspDetails,
	renderMcpDetails,
	renderWriteDetails,
	type ToolDetailHelpers,
} from "./tool-details.ts";

// ── Shared render context ────────────────────────────────────────────────────
// TranscriptDisplay's instance state, as read by the free functions extracted
// from it. TranscriptDisplay satisfies this shape naturally.

export function renderTool(
	ctx: RenderCtx,
	tool: ToolExecution,
	width: number,
	expanded = ctx.toolsExpanded,
): string[] {
	if (!ctx.renderNestedTool) {
		ctx.renderNestedTool = renderTool;
		ctx.detailSection = detailSection;
		ctx.previewBlock = previewBlock;
		ctx.computeBatchTally = computeBatchTally;
	}
	// Simple tools use the compact one-liner renderer instead of the card box.
	if (isSimpleTool(tool.tool_name, ctx.simpleTools)) {
		return renderSimpleTool(ctx, tool, width, expanded);
	}
	// Tool results, streamed output, arguments, and nested subagent details
	// are untrusted terminal input. Clone and remove every terminal control
	// before any markdown, highlighting, wrapping, or ANSI styling is added.
	tool = sanitizeToolForDisplay(ctx, tool);
	// Hook guidance is part of the model-visible tool result. Strip it only
	// from this local display copy so internal instructions never leak into
	// the user-facing transcript.
	const postEdit = extractPostEditDiagnostics(tool.result);
	tool = {
		...tool,
		result: stripInternalHookGuidance(postEdit.text),
		partialResult: stripInternalHookGuidance(tool.partialResult),
	};
	const subagent = tool.tool_name === "spawn_agent";
	const subagentBatch = tool.tool_name === "spawn_agents";
	const batchTally = subagentBatch ? computeBatchTally(ctx, tool) : null;
	const batchFailed = batchTally?.failed ?? 0;
	// Border color reflects tool state: errors and partial batch failures stay
	// loud, in-flight tools use the running accent, and finished tools settle
	// into a muted border so a transcript of successes doesn't turn into a
	// wall of colored boxes.
	const borderColor: ThemeColor = tool.isError
		? "toolError"
		: tool.isComplete && batchFailed > 0
			? "warning"
			: tool.isComplete
				? "borderMuted"
				: "toolRunning";
	const lines: string[] = [];
	const framed = hasToolFrame(tool.tool_name, expanded, ctx.simpleTools);
	if (framed) lines.push(blockTop(borderColor, width));
	const finish = (): string[] => {
		if (framed) lines.push(blockBottom(borderColor, width));
		return lines;
	};
	// Content width available inside the box: 2 border columns + 1 space of
	// padding on each side.
	const contentWidth = Math.max(20, width - 4);
	const glyph = tool.isError
		? theme.fg("toolError", "×")
		: tool.isComplete && batchFailed > 0
			? theme.fg("warning", "!")
			: tool.isComplete
				? theme.fg("toolSuccess", "✓")
				: theme.fg("toolRunning", ctx.spinnerFrame());
	const status = tool.isError
		? theme.fg("toolError", "error")
		: tool.isComplete && batchFailed > 0
			? theme.fg("warning", `partial · ${batchFailed} failed`)
			: tool.isComplete
				? theme.fg("toolSuccess", "done")
				: batchTally
					? theme.fg(
							"toolStreaming",
							`${batchTally.completed + batchTally.running}/${batchTally.total} running${
								batchTally.failed > 0 ? ` · ${batchTally.failed} failed` : ""
							}`,
						)
					: tool.partialResult || tool.streamOutput
						? theme.fg("toolStreaming", "streaming")
						: theme.fg("toolRunning", "running");
	const subagentAgent = subagent
		? String(tool.details?.agent || tool.args?.agent || "general")
		: "";

	// Extract file path for write / edit to show in header
	const filePath = (() => {
		const args = tool.args || {};
		const path =
			stringArg(args, "path") ||
			stringArg(args, "file_path") ||
			streamedStringArg(tool.partialResult, "path") ||
			streamedStringArg(tool.partialResult, "file_path") ||
			(tool.tool_name === "write"
				? /^Created\s+(.+?)(?:\s+\([^\n]*\))?(?:\n|$)/.exec(
						tool.result ?? "",
					)?.[1]
				: undefined);
		if (!path) return "";
		if (tool.tool_name === "write" || tool.tool_name === "edit") {
			return path;
		}
		return "";
	})();

	const summary = toolSummary(tool);
	const elapsed =
		tool.durationMs !== undefined ? formatDurationMs(tool.durationMs) : "";
	const base = subagent
		? `${glyph} ${theme.fg("toolTitle", "subagent")} ${theme.fg("active", subagentAgent)} ${status}`
		: subagentBatch
			? `${glyph} ${theme.fg("toolTitle", "subagents")} ${status}`
			: filePath
				? `${glyph} ${theme.fg("toolTitle", tool.tool_name)} ${hyperlinkedFilePath(filePath, `${DIM}${filePath}${RESET}`)} ${status}`
				: `${glyph} ${theme.fg("toolTitle", tool.tool_name)} ${status}`;
	const middle = summary ? `${DIM}${summary}${RESET}` : "";

	const right = elapsed ? `${DIM}${elapsed}${RESET}` : "";
	let row = `${theme.fg("muted", expanded ? "▾" : "▸")} ${[base, middle].filter(Boolean).join(` ${DIM}·${RESET} `)}`;
	if (right) {
		const available = Math.max(1, contentWidth);
		const labelWidth = Math.max(1, available - visibleWidth(right) - 2);
		row = clampLineToWidth(row, labelWidth);
		const gap = Math.max(
			1,
			available - visibleWidth(row) - visibleWidth(right),
		);
		row = `${row}${" ".repeat(gap)}${right}`;
	}
	lines.push(
		blockLine(borderColor, clampLineToWidth(row, contentWidth), width),
	);
	if (framed) lines.push(blockDivider(borderColor, width, "Output"));

	// Edits keep their compact diff preview. File writes and appends report
	// their live line count in the header and reveal content on expand.
	const showDiffResult =
		!expanded && tool.tool_name === "edit" && !!tool.result;
	if (showDiffResult) {
		const resultText = tool.result ?? "";
		const label = tool.isError ? "error" : "result";
		if (tool.isError) {
			const resultLines = resultText.split("\n");
			lines.push(
				blockLine(
					borderColor,
					`${BOLD}${theme.fg("toolError", label)}${RESET} ${resultLines[0]}`,
					width,
				),
			);
			for (let ri = 1; ri < resultLines.length; ri++) {
				lines.push(blockLine(borderColor, resultLines[ri], width));
			}
		} else {
			// Syntax-highlight the diff in collapsed view.
			const diffLines = renderDiffBlock(
				ctx,
				resultText,
				contentWidth,
				detectLanguage(filePath),
			);
			lines.push(blockLine(borderColor, `${BOLD}${label}${RESET}`, width));
			for (const dl of diffLines) {
				lines.push(blockLine(borderColor, dl, width));
			}
		}
	}
	const collapsedLines =
		!showDiffResult && !expanded && !subagent && !subagentBatch
			? collapsedToolPreview(ctx, tool, contentWidth)
			: [];
	if (collapsedLines.length > 0) {
		lines.push(
			blockLine(
				borderColor,
				clampLineToWidth(collapsedLines[0], contentWidth),
				width,
			),
		);
		for (let i = 1; i < collapsedLines.length; i++) {
			lines.push(
				blockLine(
					borderColor,
					clampLineToWidth(collapsedLines[i], contentWidth),
					width,
				),
			);
		}
	}
	for (const block of postEdit.blocks) {
		for (const dl of renderPostEditDiagnostics(block, contentWidth)) {
			lines.push(blockLine(borderColor, dl, width));
		}
	}
	if (!expanded && !subagent && !subagentBatch) return finish();
	// Spawn_agents always shows compact per-task status cards, each
	// independently clickable to expand/collapse. Once the whole tool is
	// expanded (Ctrl+O / row click), the chronological child flow / activity
	// list is appended after the per-task rows.
	if (subagentBatch) {
		// renderSubagentBatchCollapsed registers hit regions relative to its
		// own local line array (starting at 0), but its output is appended
		// after the header row already pushed above — translate by that
		// offset so a click lands on the task row it visually points at,
		// instead of resolving one row up (the header) or one row off from
		// the intended task.
		const headerOffset = lines.length;
		const collapsedLines = renderSubagentBatchCollapsed(
			ctx,
			tool,
			width,
			expanded,
		);
		lines.push(...collapsedLines);
		if (ctx._taskHitRegions) {
			for (const region of ctx._taskHitRegions) {
				region.start += headerOffset;
				region.end += headerOffset;
			}
		}
		if (expanded) {
			// Same offset issue as above: renderSubagentBatchActivityTail's
			// child-tool regions are relative to its own local line array,
			// appended after everything pushed so far.
			const tailOffset = lines.length;
			const regionsBeforeTail = ctx._taskHitRegions?.length ?? 0;
			lines.push(
				...renderSubagentBatchActivityTail(ctx, tool, width, expanded),
			);
			if (ctx._taskHitRegions) {
				for (let i = regionsBeforeTail; i < ctx._taskHitRegions.length; i++) {
					ctx._taskHitRegions[i].start += tailOffset;
					ctx._taskHitRegions[i].end += tailOffset;
				}
			}
		}
		return finish();
	}
	// /spawn and LLM-mode spawn_agent start collapsed: header only.
	// Click / Ctrl+O expands to the live stream, child tools, and final report.
	if (!expanded && subagent) {
		return finish();
	}
	lines.push(blockLine(borderColor, theme.fg("active", "◆ details"), width));
	for (const detailLine of toolDetailLines(ctx, tool, contentWidth, expanded)) {
		const wrapped = wrapText(detailLine, contentWidth);
		for (const line of wrapped) {
			lines.push(blockLine(borderColor, line, width));
		}
	}
	return finish();
}

// ── Simple-tool rendering ────────────────────────────────────────────────────
// Simple tools render as a single compact line.  When expanded the result
// flows underneath as plain lines (no box) so the transcript stays dense.
function renderSimpleTool(
	ctx: RenderCtx,
	tool: ToolExecution,
	width: number,
	expanded = ctx.toolsExpanded,
): string[] {
	tool = sanitizeToolForDisplay(ctx, tool);
	const postEdit = extractPostEditDiagnostics(tool.result);
	const displayTool = {
		...tool,
		result: stripInternalHookGuidance(postEdit.text),
		partialResult: stripInternalHookGuidance(tool.partialResult),
	};

	const lines: string[] = [];

	const glyph = tool.isError
		? theme.fg("toolError", "×")
		: tool.isComplete
			? theme.fg("toolSuccess", "✓")
			: theme.fg("toolRunning", ctx.spinnerFrame());
	const status = tool.isError
		? theme.fg("toolError", "error")
		: tool.isComplete
			? theme.fg("toolSuccess", "done")
			: tool.partialResult || tool.streamOutput
				? theme.fg("toolStreaming", "streaming")
				: theme.fg("toolRunning", "running");

	const summary = toolSummary(displayTool);
	const elapsed =
		tool.durationMs !== undefined ? formatDurationMs(tool.durationMs) : "";

	// Keep the outcome and timing aligned even when the path is very long.
	const title = `${theme.fg("muted", expanded ? "▾" : "▸")} ${glyph} ${theme.fg("toolTitle", tool.tool_name)}`;
	const available = Math.max(0, width - 4 - visibleWidth(title));
	const timing =
		elapsed && available >= visibleWidth(status) + visibleWidth(elapsed) + 4
			? `  ${theme.fg("muted", elapsed)}`
			: "";
	const tail = status + timing;
	const room = available - visibleWidth(tail) - 4;
	const clipped =
		room > 1 && visibleWidth(summary) > room
			? `${clampLineToWidth(summary, room - 1)}…`
			: summary;
	const detail =
		summary && room > 1
			? `  ${hyperlinkedFilePath(summary, theme.fg("muted", clipped))}`
			: "";
	const gap = Math.max(
		1,
		available - visibleWidth(detail) - visibleWidth(tail),
	);
	lines.push(padToLine(title + detail + " ".repeat(gap) + tail, width));

	// Expanded: show the result content as plain lines (no box).
	if (expanded) {
		const raw = displayTool.streamOutput || displayTool.result || "";
		if (raw.trim()) {
			const resultLines = wrapText(raw, Math.max(16, width - 4));
			for (const line of resultLines) {
				lines.push(padToLine(line, width));
			}
		}
		for (const block of postEdit.blocks) {
			for (const dl of renderPostEditDiagnostics(block, width - 4)) {
				lines.push(padToLine(dl, width));
			}
		}
	}

	return lines;
}

/** Compose a line of exactly `width` visible columns, left-padded with
 * two spaces for the focus-cursor prefix slot. */
function padToLine(content: string, width: number): string {
	const inner = Math.max(0, width - 2);
	const line = clampLineToWidth(content, inner);
	return (
		" ".repeat(Math.min(2, width)) +
		line +
		RESET +
		" ".repeat(Math.max(0, inner - visibleWidth(line)))
	);
}

function sanitizeToolForDisplay(
	ctx: RenderCtx,
	tool: ToolExecution,
): ToolExecution {
	let cache = ctx.sanitizedToolCache.get(tool);
	if (!cache) {
		cache = {
			result: {},
			partialResult: {},
			streamOutput: {},
		};
		ctx.sanitizedToolCache.set(tool, cache);
	}
	const sanitizeString = (
		value: string | undefined,
		field: SanitizedStringCache,
	): string | undefined => {
		if (value === undefined) return undefined;
		if (value === field.raw) {
			ctx.sanitizationMetrics.cacheHits++;
			return field.safe;
		}
		const incremental =
			field.raw !== undefined &&
			field.safe !== undefined &&
			value.startsWith(field.raw) &&
			!new RegExp(`[\\r${ESC}\\x80-\\x9f]`, "u").test(field.raw);
		const pending = incremental ? value.slice(field.raw?.length ?? 0) : value;
		ctx.sanitizationMetrics.scannedCharacters += pending.length;
		const safe = incremental
			? field.safe + sanitizeTerminalText(pending)
			: sanitizeTerminalText(pending);
		field.raw = value;
		field.safe = safe;
		return safe;
	};
	if (tool.args !== cache.argsSource) {
		cache.argsSource = tool.args;
		cache.argsSafe = sanitizeTerminalValue(tool.args);
	}
	return {
		...tool,
		tool_name: sanitizeTerminalText(tool.tool_name),
		tool_call_id: tool.tool_call_id
			? sanitizeTerminalText(tool.tool_call_id)
			: tool.tool_call_id,
		result: sanitizeString(tool.result, cache.result),
		partialResult: sanitizeString(tool.partialResult, cache.partialResult),
		streamOutput: sanitizeString(tool.streamOutput, cache.streamOutput),
		args: cache.argsSafe,
		// Subagent detail objects mutate in place as child events arrive, so
		// revalidate that structure rather than caching by object identity.
		details: sanitizeTerminalValue(tool.details),
	};
}

export function getSanitizationMetrics(ctx: RenderCtx): {
	cacheHits: number;
	scannedCharacters: number;
} {
	return { ...ctx.sanitizationMetrics };
}

// ── Collapsed tool preview ────────────────────────────────────────────────────
const ansiRegex = new RegExp(`${ESC}\\[[0-9;]*m`, "gu");

function stripAnsi(text: string): string {
	return text.replace(ansiRegex, "");
}

/** Return the last N lines of a tool's detail content for collapsed rendering. */
const COLLAPSED_PREVIEW_LINES = 10;

function collapsedToolPreview(
	ctx: RenderCtx,
	tool: ToolExecution,
	contentWidth: number,
): string[] {
	const detailLines = toolDetailLines(ctx, tool, contentWidth, false);
	return detailLines.slice(-COLLAPSED_PREVIEW_LINES);
}

function renderPostEditDiagnostics(
	block: PostEditDiagnosticBlock,
	width: number,
): string[] {
	const count = block.diagnostics.length;
	const lines = [
		`${theme.fg("warning", "◆")} ${BOLD}${theme.fg("warning", "DIAGNOSTICS")}${RESET} ${DIM}${count} issue${count === 1 ? "" : "s"}${RESET}`,
		`${theme.fg("muted", block.file)}${RESET}`,
	];
	if (count === 0) {
		lines.push(
			`${DIM}Diagnostics were reported but could not be parsed.${RESET}`,
		);
		return lines;
	}
	for (const diagnostic of block.diagnostics) {
		const label = diagnostic.label ? ` ${diagnostic.label}` : "";
		lines.push(
			`${theme.fg("toolError", "×")} ${theme.fg("active", `${diagnostic.line}:${diagnostic.column}`)}${theme.fg("muted", label)}${RESET}`,
		);
		for (const messageLine of wrapText(
			diagnostic.message,
			Math.max(16, width - 6),
		)) {
			lines.push(`  ${messageLine}${RESET}`);
		}
	}
	return lines;
}

function detailSection(label: string, meta = ""): string {
	return `${theme.fg("active", "── ")}${BOLD}${label.toUpperCase()}${RESET}${meta ? `  ${DIM}${meta}${RESET}` : ""}`;
}

/** detailSection("file", path), with the path wrapped as a clickable
 * file:// hyperlink when the terminal supports OSC 8. */
function detailSectionFile(path: string): string {
	return `${theme.fg("active", "── ")}${BOLD}FILE${RESET}  ${hyperlinkedFilePath(path, `${DIM}${path}${RESET}`)}`;
}

function isAppendMode(tool: ToolExecution): boolean {
	const args = tool.args || {};
	return Boolean(args.append);
}

function toolSummary(tool: ToolExecution): string {
	const args = tool.args || {};
	const path = stringArg(args, "path") || stringArg(args, "file_path");
	if (tool.tool_name === "write") {
		const content = writeFileContent(tool) || "";
		const lineCount = content ? content.split("\n").length : 0;
		const verb = isAppendMode(tool) ? "appended" : "written";
		return `${lineCount} line${lineCount === 1 ? "" : "s"} ${verb}${
			tool.isComplete ? "" : " so far"
		}`;
	}
	if (tool.tool_name === "edit") {
		const editCount = Array.isArray(args.edits) ? args.edits.length : 1;
		return `${editCount} edit${editCount === 1 ? "" : "s"}`;
	}
	if (tool.tool_name === "bash") {
		return compactText(stringArg(args, "command") || "");
	}
	if (tool.tool_name === "read") {
		return path ?? "";
	}
	if (tool.tool_name === "rg_search") {
		return compactText(stringArg(args, "pattern") || "");
	}
	if (tool.tool_name.startsWith("mcp__")) {
		return [
			tool.tool_name.replace(/^mcp__/, "").replace(/__/g, "."),
			tool.result ? compactText(tool.result).slice(0, 80) : "",
		]
			.filter(Boolean)
			.join(" · ");
	}
	if (tool.tool_name === "spawn_agent") {
		return compactText(stringArg(args, "task") || "").slice(0, 80);
	}
	if (tool.tool_name === "spawn_agents") {
		const tasks = Array.isArray(args.tasks) ? args.tasks.length : 0;
		return tasks ? `${tasks} tasks` : "";
	}
	if (path) return path;
	const result = tool.result ?? tool.partialResult;
	return result ? compactText(result).slice(0, 80) : "";
}

function toolDetailLines(
	ctx: RenderCtx,
	tool: ToolExecution,
	width: number,
	expanded: boolean,
): string[] {
	const args = tool.args || {};
	const lines: string[] = [];
	const result = tool.result ?? tool.partialResult;

	if (tool.tool_name === "spawn_agent") {
		return renderSubagentDetails(ctx, tool, width, expanded);
	}

	if (tool.isError && result && isPermissionRejection(result)) {
		lines.push(...renderPermissionBlock(ctx, result, width));
		return lines;
	}

	if (tool.tool_name === "write") {
		lines.push(
			...renderWriteDetails(ctx, tool, width, expanded, toolDetailHelpers),
		);
	} else if (tool.tool_name === "edit") {
		lines.push(
			...renderEditDetails(ctx, tool, width, expanded, toolDetailHelpers),
		);
	} else if (tool.tool_name === "file_diff") {
		lines.push(...renderFileDiffDetails(ctx, tool, width, toolDetailHelpers));
	} else if (tool.tool_name === "bash") {
		lines.push(...renderBashDetails(ctx, tool, width, toolDetailHelpers));
	} else if (tool.tool_name === "eval") {
		lines.push(...renderEvalDetails(ctx, tool, width, toolDetailHelpers));
	} else if (tool.tool_name === "lsp") {
		lines.push(...renderLspDetails(ctx, tool, width, toolDetailHelpers));
	} else if (tool.tool_name.startsWith("mcp__")) {
		lines.push(...renderMcpDetails(ctx, tool, width, toolDetailHelpers));
	} else {
		const argText = JSON.stringify(args, null, 2);
		if (argText && argText !== "{}") {
			lines.push(detailSection("arguments"));
			lines.push(...argText.split("\n"));
		}
	}

	if (
		result &&
		!["write", "edit", "file_diff", "bash"].includes(tool.tool_name) &&
		!tool.tool_name.startsWith("mcp__")
	) {
		lines.push(detailSection(tool.isError ? "error" : "result"));
		lines.push(...previewBlock(ctx, result, width));
	} else if (!result && !tool.isComplete) {
		lines.push(`${DIM}waiting for result...${RESET}`);
	}

	// Preserve internal spacing and styling, without empty rows above the footer.
	while (lines.length > 0 && stripAnsi(lines.at(-1) ?? "").trim() === "") {
		lines.pop();
	}
	return lines;
}

/**
 * Live progress tally for a spawn_agents batch, derived from the structured
 * `details.taskStatus` map (populated from subagent_lifecycle events — see
 * Transcript.handleSubagentLifecycle) rather than parsing a marker-string
 * stream. The tool only reports structured total/completed/failed once
 * every task finishes, so taskStatus is also the only live signal before
 * that — reused by both the collapsed header and the expanded per-task
 * breakdown.
 */
function computeBatchTally(
	_ctx: RenderCtx,
	tool: ToolExecution,
): {
	total: number;
	completed: number;
	failed: number;
	running: number;
	liveStatus: Map<number, "running" | "completed" | "failed">;
	taskElapsedMs: Map<number, number>;
} {
	const tasks = Array.isArray(tool.args?.tasks)
		? tool.args.tasks.filter(
				(task): task is Record<string, unknown> =>
					typeof task === "object" && task !== null,
			)
		: [];
	const details = tool.details ?? {};
	const taskStatus =
		(details.taskStatus as Record<
			number,
			{
				status: "running" | "completed" | "failed";
				startedAt: number;
				endedAt?: number;
			}
		>) ?? {};
	const liveStatus = new Map<number, "running" | "completed" | "failed">();
	const taskElapsedMs = new Map<number, number>();
	const now = Date.now();
	for (const [key, entry] of Object.entries(taskStatus)) {
		const index = Number(key);
		liveStatus.set(index, entry.status);
		taskElapsedMs.set(index, (entry.endedAt ?? now) - entry.startedAt);
	}

	const completed =
		typeof details.completed === "number" && Number.isFinite(details.completed)
			? Math.max(0, Math.trunc(details.completed))
			: [...liveStatus.values()].filter(s => s === "completed").length;
	const failed =
		typeof details.failed === "number" && Number.isFinite(details.failed)
			? Math.max(0, Math.trunc(details.failed))
			: [...liveStatus.values()].filter(s => s === "failed").length;
	const running = [...liveStatus.values()].filter(
		status => status === "running",
	).length;
	const reportedTotal =
		typeof details.total === "number" && Number.isFinite(details.total)
			? Math.max(0, Math.trunc(details.total))
			: 0;
	const observedTotal =
		liveStatus.size > 0 ? Math.max(...liveStatus.keys()) + 1 : 0;
	// Tool arguments can still be streaming when the first progress marker
	// arrives. Never render an impossible ratio such as "1/0", and also
	// defend against stale or malformed structured totals.
	const total = Math.max(
		reportedTotal,
		tasks.length,
		observedTotal,
		completed + failed + running,
	);
	return { total, completed, failed, running, liveStatus, taskElapsedMs };
}

function writeFileContent(tool: ToolExecution): string | undefined {
	return (
		stringArg(tool.args || {}, "content") ??
		streamedStringArgLive(tool.partialResult, "content")
	);
}

// ── Shared low-level content-block helpers ──────────────────────────────────
// Used by both the per-tool-type detail renderers and the subagent renderers.

function renderPermissionBlock(
	ctx: RenderCtx,
	result: string,
	width: number,
): string[] {
	const lines = [
		`${theme.fgRaw("warning")}${BOLD}permission / rejection${RESET}`,
		...previewBlock(ctx, result, width),
	];
	return lines;
}

function renderMcpResultBlocks(
	ctx: RenderCtx,
	result: string,
	width: number,
): string[] {
	const parsed = parseJsonMaybe(result);
	if (!parsed) return previewBlock(ctx, result, width);
	const content =
		parsed && typeof parsed === "object"
			? (parsed as Record<string, unknown>).content
			: undefined;
	if (Array.isArray(content)) {
		const lines: string[] = [];
		content.forEach((item, index) => {
			const block = item as Record<string, unknown>;
			lines.push(
				`${DIM}block ${index + 1}: ${String(block.type || "content")}${RESET}`,
			);
			if (typeof block.text === "string") {
				lines.push(...previewBlock(ctx, block.text, width));
			} else {
				lines.push(...previewBlock(ctx, JSON.stringify(block, null, 2), width));
			}
		});
		return lines;
	}
	return previewBlock(ctx, JSON.stringify(parsed, null, 2), width);
}

function renderDiffBlock(
	ctx: RenderCtx,
	diff: string,
	width: number,
	language?: string,
): string[] {
	return renderCodeDiff(
		truncateText(diff, ctx.maxMessageLength),
		width,
		language,
	);
}

function stripInternalMarkers(text: string): string {
	// Remove post-tool-use-hook and its entire content
	let cleaned = text.replace(
		/<\/?post-tool-use-hook(\s[^>]*)?>([\s\S]*?)<\/post-tool-use-hook>/gi,
		"",
	);
	cleaned = cleaned.replace(
		/<\/?context_guidance(\s[^>]*)?>([\s\S]*?)<\/context_guidance>/gi,
		"",
	);
	// Remove tip element and its content
	cleaned = cleaned.replace(/<\/?tip(\s[^>]*)?>([\s\S]*?)<\/tip>/gi, "");
	return cleaned;
}

function renderTerminalBlock(
	ctx: RenderCtx,
	text: string,
	width: number,
): string[] {
	if (!text) return [`${DIM}(no output)${RESET}`];
	const rawLines = truncateText(
		stripInternalMarkers(text),
		ctx.maxMessageLength,
	).split("\n");
	const lines: string[] = [];
	for (const raw of rawLines) {
		const content = raw.length ? raw.replace(/\t/g, "    ") : " ";
		const color = raw.startsWith("Error:")
			? theme.fgRaw("diffRemoved")
			: theme.fgRaw("terminalOutput");
		if (visibleWidth(content) <= width) {
			lines.push(`${color}${content}${RESET}`);
		} else {
			for (const wrapped of wrapText(content, width)) {
				lines.push(`${color}${wrapped}${RESET}`);
			}
		}
	}
	return lines;
}

function previewBlock(
	ctx: RenderCtx,
	text: string,
	width: number,
	maxChars = ctx.maxMessageLength,
): string[] {
	if (!text) return [`${DIM}(empty)${RESET}`];
	const cleaned = stripInternalMarkers(text);
	const preview =
		cleaned.length > maxChars
			? withTruncationMarker(cleaned.slice(0, maxChars))
			: cleaned;
	const rawLines = preview.split("\n");
	const lines: string[] = [];
	let prevEmpty = false;
	for (const raw of rawLines) {
		const isEmpty = raw.length === 0;
		const formatted = isEmpty ? " " : raw.replace(/\t/g, "    ");
		if (isEmpty && prevEmpty) continue; // collapse consecutive blanks
		prevEmpty = isEmpty;
		if (visibleWidth(formatted) <= width) {
			lines.push(formatted);
		} else {
			for (const wrapped of wrapText(formatted, width)) {
				lines.push(wrapped);
			}
		}
	}
	return lines;
}

// ── Tool block styling ──────────────────────────────────────────────────────
// Every rendered line inside a tool box must have the exact same visible
// width so the vertical borders line up regardless of content length.

/**
 * Paint a fully-composed box row with the tool-block background. Content
 * inside the row commonly carries its own `RESET` (e.g. `${DIM}...${RESET}`),
 * which would otherwise cut the background short mid-line — reapply it after
 * every reset, and end on SGR 49 (background-only reset) rather than a full
 * `RESET` so the row's own foreground colors survive to the end of the line.
 */
function paintBlockBg(row: string): string {
	const bg = theme.bgRaw("toolBlockBg");
	const stabilized = row.replace(new RegExp(`${ESC}\\[0m`, "g"), `$&${bg}`);
	return `${bg}${stabilized}\x1b[49m`;
}

function blockTop(color: ThemeColor, width: number): string {
	return paintBlockBg(
		theme.fg(
			color,
			`${BOX.tl}${BOX.horiz.repeat(Math.max(1, width - 2))}${BOX.tr}`,
		),
	);
}

function blockBottom(color: ThemeColor, width: number): string {
	return paintBlockBg(
		theme.fg(
			color,
			`${BOX.bl}${BOX.horiz.repeat(Math.max(1, width - 2))}${BOX.br}`,
		),
	);
}

/**
 * Divider separating the tool call's header row from the rest of the box,
 * e.g. `├----Output──────────────────────┤`.
 */
function blockDivider(color: ThemeColor, width: number, label: string): string {
	const innerWidth = Math.max(1, width - 2);
	const leftFill = Math.min(4, Math.max(0, innerWidth - label.length));
	const rightFill = Math.max(0, innerWidth - label.length - leftFill);
	const rule = `${BOX.horiz.repeat(leftFill)}${label}${BOX.horiz.repeat(rightFill)}`;
	return paintBlockBg(theme.fg(color, `${BOX.teeLeft}${rule}${BOX.teeRight}`));
}

/** One content row inside a tool box, padded and clamped so both borders align. */
function blockLine(color: ThemeColor, content: string, width: number): string {
	const innerWidth = Math.max(1, width - 2);
	const clamped = clampLineToWidth(` ${content}`, innerWidth);
	const pad = " ".repeat(Math.max(0, innerWidth - visibleWidth(clamped)));
	const v = theme.fg(color, BOX.vert);
	return paintBlockBg(`${v}${clamped}${pad}${v}`);
}
