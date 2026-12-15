// ── Widget Factory — produces WidgetData[] from status state ────────────────
// Maps the existing StatusBar StatusInfo fields → typed WidgetData for each
// WidgetId. The layout/renderer layer then positions widgets per config.

import type { BuiltinWidgetId, WidgetData, WidgetId } from "./types.ts";

export type { WidgetData, WidgetId };

import {
	clampLineToWidth,
	DIM,
	RESET,
	visibleWidth,
} from "../terminal/core.ts";
import { type ThemeColor, theme } from "../terminal/theme.ts";

/* ════════════════════════════════════════════════════════════════════════════
 *  StatusInfo — subset of StatusBar StatusInfo needed by the factory
 * ════════════════════════════════════════════════════════════════════════════ */

export interface WidgetFactoryStatus {
	thinkingLevel: string;
	inferenceMode: string;
	cacheReadTokens?: number;
	turnCount: number;
	messageCount: number;
	phase: string;
	model: string;
	cwd: string;
	virtualEnv?: string;
	virtualEnvPythonVersion?: string;
	branch: string;
	gitModified?: number;
	gitStaged?: number;
	gitUntracked?: number;
	gitCommit?: string;
	gitAhead?: number;
	gitBehind?: number;
	gitAddedLines?: number;
	gitRemovedLines?: number;
	contextTokens: number;
	contextMaxTokens?: number;
	contextCompacted: boolean;
	sessionTitle?: string;
	goalCondition?: string;
	goalTurnCount?: number;
	goalElapsed?: number;
	mcpServerCount?: number;
	mcpLoading?: boolean;
	sandboxMode?: "none" | "code" | "full";
	permissionMode?: string;
	workflowMode?: "act" | "plan";
	executionProfile?: "autonomous" | "minimal";
	promptTokens?: number;
	completionTokens?: number;
	rtkProxyEnabled?: boolean;
	legroomEnabled?: boolean;
	graphicianEnabled?: boolean;
	fffgrepEnabled?: boolean;
	runPhase?: string;
	runtimeRetry?: string;
	runtimeRepair?: string;
	activeSubagents?: number;
	tick?: number; // 0-7 for spinner animation
}

// ── Widget data helpers ──────────────────────────────────────────────────────

function empty(id: WidgetId): WidgetData {
	return { id, text: "", empty: true };
}

function withIcon(id: WidgetId, icon: string, text: string): WidgetData {
	return { id, icon, text };
}

function styled(
	id: WidgetId,
	color: string,
	label: string,
	value: string,
): WidgetData {
	// Returns {label prefix + colored value} as text; no separate icon
	const labelText = label ? `${DIM}${label}${RESET}` : "";
	return { id, text: `${labelText} ${color}${value}${RESET}` };
}

function tokenStr(tokens: number): string {
	if (tokens >= 1_000_000) {
		const v = tokens / 1_000_000;
		return v % 1 === 0 ? `${Math.round(v)}M` : `${v.toFixed(1)}M`;
	}
	if (tokens >= 1000) {
		const v = tokens / 1000;
		return v % 1 === 0 ? `${Math.round(v)}k` : `${v.toFixed(1)}k`;
	}
	return String(tokens);
}

// ── Widget provider functions ────────────────────────────────────────────────
// Each function takes status and returns WidgetData (or empty).

const PHASE_SPINNERS = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧"];

const PHASE_LABELS: Record<string, { label: string; color: ThemeColor }> = {
	ready: { label: "READY", color: "phaseReady" },
	thinking: { label: "THINKING", color: "phaseThinking" },
	tool: { label: "TOOL", color: "phaseTool" },
	verifying: { label: "VERIFYING", color: "phaseThinking" },
	streaming: { label: "STREAMING", color: "phaseStreaming" },
	waiting: { label: "WAITING", color: "accent" },
	approval: { label: "APPROVAL", color: "warning" },
	failed: { label: "FAILED", color: "error" },
	compacting: { label: "COMPACTING", color: "phaseCompacting" },
	branching: { label: "BRANCHING", color: "phaseBranching" },
	cancelling: { label: "CANCELLING", color: "muted" },
	error: { label: "ERROR", color: "error" },
};

function phaseWidget(status: WidgetFactoryStatus): WidgetData {
	const tick = status.tick ?? 0;
	const spinner = PHASE_SPINNERS[tick % 8];
	const raw = status.phase || "ready";
	const info: { label: string; color: ThemeColor } = PHASE_LABELS[raw] ?? {
		label: raw.toUpperCase(),
		color: "muted",
	};
	const withSpinner =
		raw === "thinking" ||
		raw === "tool" ||
		raw === "verifying" ||
		raw === "streaming" ||
		raw === "compacting" ||
		raw === "branching" ||
		raw === "cancelling"
			? `${spinner} ${info.label}`
			: raw === "waiting" || raw === "approval"
				? `◆ ${info.label}`
				: raw === "failed" || raw === "error"
					? `× ${info.label}`
					: `● ${info.label}`;
	return withIcon(
		"phase",
		"",
		theme.fg(theme.hasColor(info.color) ? info.color : "success", withSpinner),
	);
}

function runtimeStatusWidget(status: WidgetFactoryStatus): WidgetData {
	// The visible phase widget already communicates READY/THINKING/TOOL. The
	// harness phase (usually just "turn") is internal plumbing and duplicated
	// that information as "◈ turn" in the footer. Keep only actionable details.
	const parts: string[] = [];
	if (status.runtimeRetry) parts.push(`retry ${status.runtimeRetry}`);
	if (status.runtimeRepair) parts.push(`repair ${status.runtimeRepair}`);
	if (status.activeSubagents) parts.push(`agents ${status.activeSubagents}`);
	if (parts.length === 0) return empty("runtime-status");
	const tone =
		status.runtimeRetry || status.runtimeRepair ? "warning" : "accent";
	return {
		id: "runtime-status",
		text: theme.fg(tone, parts.join(" · ")),
		compactText: theme.fg(
			tone,
			!status.runtimeRetry && status.runtimeRepair ? "repair" : parts[0],
		),
	};
}

function shortName(name: string, width: number): string {
	return visibleWidth(name) <= width
		? name
		: `${clampLineToWidth(name, width - 1)}…`;
}

function modelWidget(status: WidgetFactoryStatus): WidgetData {
	if (!status.model) return empty("model");
	return {
		id: "model",
		text: theme.fg("toolTitle", status.model),
		compactText: theme.fg(
			"toolTitle",
			status.model.split("/").at(-1) || status.model,
		),
	};
}

function thinkingWidget(status: WidgetFactoryStatus): WidgetData {
	const lvl = status.thinkingLevel;
	if (lvl === "off") {
		return empty("thinking");
	}
	const levelColors: Record<string, string> = {
		low: theme.fgRaw("levelLow"),
		medium: theme.fgRaw("levelMedium"),
		high: theme.fgRaw("levelHigh"),
		xhigh: theme.fgRaw("levelXhigh"),
	};
	const color = levelColors[lvl] ?? theme.fgRaw("accent");
	return {
		...styled("thinking", color, "think:", lvl.toUpperCase()),
		compactText: `${color}think ${lvl}${RESET}`,
	};
}

function contextBarWidget(status: WidgetFactoryStatus): WidgetData {
	const tokens = Math.max(0, Math.round(status.contextTokens || 0));
	const maxTokens = status.contextMaxTokens;
	if (!maxTokens || maxTokens <= 0) {
		return tokens
			? withIcon(
					"context-bar",
					"",
					theme.fg("muted", `ctx ${tokenStr(tokens)}`),
				)
			: empty("context-bar");
	}

	const ratio = Math.min(1, tokens / maxTokens);
	const tone =
		ratio >= 0.9
			? "contextCritical"
			: ratio >= 0.75
				? "contextWarning"
				: "contextGood";
	const filled = Math.round(8 * ratio);
	const meter =
		theme.fg(tone, "━".repeat(filled)) +
		theme.fg("separator", "─".repeat(8 - filled));
	const usage = `${tokenStr(tokens)}/${tokenStr(maxTokens)}`;
	const label = theme.fg("muted", "ctx");
	const percent = theme.fg(tone, `${(100 * ratio).toFixed(1)}%`);
	return {
		id: "context-bar",
		text: `${label} ${theme.fg("muted", usage)} ${meter} ${percent}`,
		compactText: `${label} ${theme.fg(tone, `${Math.round(100 * ratio)}%`)}`,
	};
}

function contextCapacityWidget(status: WidgetFactoryStatus): WidgetData {
	if (!status.contextMaxTokens || status.contextMaxTokens === 0)
		return empty("context-capacity");
	const str = tokenStr(status.contextMaxTokens);
	return styled("context-capacity", theme.fgRaw("dim"), "cap:", str);
}

function tokenFlowWidget(status: WidgetFactoryStatus): WidgetData {
	const hasIn = status.promptTokens !== undefined;
	const hasOut = status.completionTokens !== undefined;
	if (!hasIn && !hasOut) return empty("token-flow");

	const inStr =
		status.promptTokens === undefined ? "–" : tokenStr(status.promptTokens);
	const outStr =
		status.completionTokens === undefined
			? "–"
			: tokenStr(status.completionTokens);
	return {
		id: "token-flow",
		text: theme.fg("muted", `↑${inStr} ↓${outStr}`),
	};
}

function cacheReadWidget(status: WidgetFactoryStatus): WidgetData {
	if (!status.cacheReadTokens) return empty("cache-read");
	return styled(
		"cache-read",
		theme.fgRaw("muted"),
		"cache read:",
		tokenStr(status.cacheReadTokens),
	);
}

function cacheWriteWidget(status: WidgetFactoryStatus): WidgetData {
	if (!status.cacheReadTokens) return empty("cache-write");
	// We don't have cache-write count in our status — skip for now
	return empty("cache-write");
}

function cacheHitRateWidget(): WidgetData {
	// Not yet tracked in our system
	return empty("cache-hit-rate");
}

function locationWidget(status: WidgetFactoryStatus): WidgetData {
	const home = process.env.HOME || "";
	let cwd = status.cwd || process.cwd();
	if (home && cwd.startsWith(home)) {
		cwd = `~${cwd.slice(home.length)}`;
	}
	const parts = cwd.split("/").filter(Boolean);
	const name = parts[parts.length - 1] || ".";
	return withIcon("location", "", theme.fg("muted", name));
}

function virtualEnvWidget(status: WidgetFactoryStatus): WidgetData {
	if (!status.virtualEnv) return empty("virtual-env");
	const normalized = status.virtualEnv.replace(/[\\/]+$/, "");
	const name = normalized.split(/[\\/]/).pop() || normalized;
	const version = status.virtualEnvPythonVersion
		? ` · py${status.virtualEnvPythonVersion}`
		: "";
	return withIcon("virtual-env", "", theme.fg("success", `${name}${version}`));
}

function branchWidget(status: WidgetFactoryStatus): WidgetData {
	if (!status.branch) return empty("branch");
	let text = theme.fg("muted", `⎇ ${status.branch}`);
	if (status.gitModified)
		text += ` ${theme.fg("warning", `*${status.gitModified}`)}`;
	if (status.gitStaged)
		text += ` ${theme.fg("success", `+${status.gitStaged}`)}`;
	if (status.gitUntracked)
		text += ` ${theme.fg("muted", `?${status.gitUntracked}`)}`;
	const dirty = status.gitModified || status.gitStaged || status.gitUntracked;
	return {
		id: "branch",
		text,
		compactText:
			theme.fg("muted", `⎇ ${status.branch}`) +
			(dirty ? theme.fg("warning", "•") : ""),
	};
}

function commitWidget(status: WidgetFactoryStatus): WidgetData {
	if (!status.gitCommit) return empty("commit");
	return styled("commit", theme.fgRaw("muted"), "commit:", status.gitCommit);
}

function gitDiffAddedWidget(status: WidgetFactoryStatus): WidgetData {
	if (!status.gitAddedLines) return empty("git-diff-added");
	const val = `+${status.gitAddedLines}`;
	return withIcon("git-diff-added", "↗", theme.fg("success", val));
}

function gitDiffRemovedWidget(status: WidgetFactoryStatus): WidgetData {
	if (!status.gitRemovedLines) return empty("git-diff-removed");
	return withIcon(
		"git-diff-removed",
		"↘",
		theme.fg("error", `-${status.gitRemovedLines}`),
	);
}

function gitStatusWidget(status: WidgetFactoryStatus): WidgetData {
	const hasRepository = Boolean(
		status.branch ||
			status.gitCommit ||
			status.gitAhead ||
			status.gitBehind ||
			status.gitModified ||
			status.gitStaged ||
			status.gitUntracked,
	);
	if (!hasRepository) return empty("git-status");
	const parts: string[] = [];
	if (status.gitAhead) parts.push(`↑${status.gitAhead}`);
	if (status.gitBehind) parts.push(`↓${status.gitBehind}`);
	const dirty =
		(status.gitModified ?? 0) +
		(status.gitStaged ?? 0) +
		(status.gitUntracked ?? 0);
	if (dirty) parts.push(`${dirty} changed`);
	else parts.push("clean");
	return styled(
		"git-status",
		theme.fgRaw(dirty ? "warning" : "success"),
		"git:",
		parts.join(" "),
	);
}

function pullRequestWidget(_status: WidgetFactoryStatus): WidgetData {
	// PR number not in current status — requires bridge data
	return empty("pull-request");
}

function pullRequestReviewThreadsWidget(): WidgetData {
	return empty("pull-request-review-threads");
}

function pullRequestCiStatusWidget(): WidgetData {
	return empty("pull-request-ci-status");
}

function inferenceModeWidget(status: WidgetFactoryStatus): WidgetData {
	const mode = status.inferenceMode;
	if (!mode || mode === "none") return empty("inference-mode");
	const labels: Record<string, string> = {
		"thinking-general": "THINK GEN",
		"thinking-coding": "THINK CODE",
		"instruct-general": "INSTRUCT",
		"instruct-reasoning": "REASON",
	};
	const label = labels[mode] ?? mode.toUpperCase();
	return {
		...styled("inference-mode", theme.fgRaw("muted"), "mode:", label),
		compactText: theme.fg("muted", label.toLowerCase()),
	};
}

function sandboxWidget(status: WidgetFactoryStatus): WidgetData {
	const mode = status.sandboxMode ?? "code";
	if (mode === "none") {
		return styled("sandbox", theme.fgRaw("levelOff"), "sandbox", "off");
	}
	return styled("sandbox", theme.fgRaw("muted"), "sandbox", mode);
}

function permissionWidget(status: WidgetFactoryStatus): WidgetData {
	const mode = status.workflowMode ?? "act";
	return mode === "plan"
		? withIcon("permission", "", theme.fg("warning", "plan"))
		: withIcon("permission", "", theme.fg("muted", "act"));
}

function mcpWidget(status: WidgetFactoryStatus): WidgetData {
	if (!status.mcpServerCount && !status.mcpLoading) return empty("mcp");
	if (status.mcpLoading) {
		return styled("mcp", theme.fgRaw("warning"), "mcp:", "loading…");
	}
	const count = status.mcpServerCount || 0;
	return styled("mcp", theme.fgRaw("muted"), "mcp:", `${count}`);
}

function rtkWidget(status: WidgetFactoryStatus): WidgetData {
	if (!status.rtkProxyEnabled) return empty("rtk");
	return styled("rtk", theme.fgRaw("accent"), "rtk", "on");
}

function toggleWidget(
	id: WidgetId,
	label: string,
	enabled: boolean,
): WidgetData {
	return styled(
		id,
		theme.fgRaw(enabled ? "success" : "dim"),
		`${label}:`,
		enabled ? "on" : "off",
	);
}

function graphicianWidget(status: WidgetFactoryStatus): WidgetData {
	return toggleWidget("graphician", "gph", status.graphicianEnabled ?? true);
}

function legroomWidget(status: WidgetFactoryStatus): WidgetData {
	return status.legroomEnabled
		? styled("legroom", theme.fgRaw("success"), "leg:", "sdk")
		: empty("legroom");
}

function fffgrepWidget(status: WidgetFactoryStatus): WidgetData {
	return toggleWidget("fffgrep", "fff", status.fffgrepEnabled ?? true);
}

function totalCostWidget(): WidgetData {
	// Cost tracking not yet implemented
	return empty("total-cost");
}

function goalWidget(status: WidgetFactoryStatus): WidgetData {
	const cond = status.goalCondition;
	if (!cond) return empty("goal");
	const turns = status.goalTurnCount || 0;
	const elapsed = status.goalElapsed || 0;
	const mins = Math.floor(elapsed / 60);
	const secs = elapsed % 60;
	const timeStr = mins > 0 ? `${mins}m${secs}s` : `${secs}s`;
	const count = `${turns} ${turns === 1 ? "turn" : "turns"}`;
	return {
		...styled(
			"goal",
			theme.fgRaw("accent"),
			"◎",
			`${shortName(cond.replace(/\s+/g, " "), 24)} (${count}, ${timeStr})`,
		),
		compactText: theme.fg("accent", `◎ ${count} · ${timeStr}`),
	};
}

function executionProfileWidget(status: WidgetFactoryStatus): WidgetData {
	const profile = status.executionProfile === "autonomous" ? "auto" : "minimal";
	return {
		id: "execution-profile",
		text: theme.fg("muted", `exec: ${profile}`),
		compactText: theme.fg("muted", profile),
	};
}

/* ════════════════════════════════════════════════════════════════════════════
 *  Provider registry — maps WidgetId → provider function
 * ════════════════════════════════════════════════════════════════════════════ */

const PROVIDERS: Record<
	BuiltinWidgetId,
	(status: WidgetFactoryStatus) => WidgetData
> = {
	model: modelWidget,
	thinking: thinkingWidget,
	phase: phaseWidget,
	"runtime-status": runtimeStatusWidget,
	"context-bar": contextBarWidget,
	"context-capacity": contextCapacityWidget,
	"token-flow": tokenFlowWidget,
	"cache-read": cacheReadWidget,
	"cache-write": cacheWriteWidget,
	"cache-hit-rate": cacheHitRateWidget,
	location: locationWidget,
	"virtual-env": virtualEnvWidget,
	branch: branchWidget,
	commit: commitWidget,
	"git-diff-added": gitDiffAddedWidget,
	"git-diff-removed": gitDiffRemovedWidget,
	"git-status": gitStatusWidget,
	"pull-request": pullRequestWidget,
	"pull-request-review-threads": pullRequestReviewThreadsWidget,
	"pull-request-ci-status": pullRequestCiStatusWidget,
	"inference-mode": inferenceModeWidget,
	sandbox: sandboxWidget,
	permission: permissionWidget,
	mcp: mcpWidget,
	rtk: rtkWidget,
	legroom: legroomWidget,
	graphician: graphicianWidget,
	fffgrep: fffgrepWidget,
	goal: goalWidget,
	"execution-profile": executionProfileWidget,
	"total-cost": totalCostWidget,
};

/** Produce all enabled widgets from status state. Returns flat list of
 * WidgetData in the order determined by their config (row + position). */
export function produceWidgets(status: WidgetFactoryStatus): WidgetData[] {
	const results: WidgetData[] = [];
	for (const id of Object.keys(PROVIDERS) as BuiltinWidgetId[]) {
		try {
			const data = PROVIDERS[id](status);
			if (!data.empty) {
				results.push(data);
			}
		} catch {
			// Widget provider crashed — skip it silently to avoid breaking render
		}
	}
	return results;
}
