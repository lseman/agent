import { clampLineToWidth } from "../../../terminal/core.ts";
import { theme } from "../../../terminal/theme.ts";
import { sanitizeTerminalText } from "../../terminal-sanitize.ts";
import { renderMarkdownLines } from "./markdown-table.ts";

/** Present known rule envelopes without changing the instruction sent to the model. */
export function renderRuleReminder(
	content: string,
	width: number,
): string[] | null {
	const raw = content
		.replace(/^\[System\]\s*/, "")
		.replace(/^(?:\s*<!--[\s\S]*?-->\s*)+/, "")
		.trim();
	if (!/^<system-(?:reminder|interrupt)\b/i.test(raw)) return null;
	const source = sanitizeTerminalText(raw);
	const match =
		/^<(system-reminder|system-interrupt)\b([^>]*)>([\s\S]*?)<\/\1>$/i.exec(
			source,
		);
	if (!match) return null;
	const attributes = new Map(
		[...match[2].matchAll(/([\w-]+)\s*=\s*(["'])(.*?)\2/g)].map(m => [
			m[1],
			m[3],
		]),
	);
	if (attributes.get("reason") !== "rule_violation") return null;
	const interrupted = match[1].toLowerCase() === "system-interrupt";
	const tone = interrupted ? "warning" : "reasoningLabel";
	let body = match[3].trim();
	// Built-in templates put model-facing enforcement instructions in the first
	// paragraph. The card's status replaces that boilerplate for the reader.
	const paragraph = body.indexOf("\n\n");
	if (
		paragraph >= 0 &&
		/^(?:User-defined rule matched|Output interrupted: violated user-defined rule\.)/.test(
			body,
		)
	)
		body = body.slice(paragraph).trim();
	const path = attributes.get("path");
	const title = theme.fg(
		tone,
		interrupted ? "◆ RULE INTERRUPT" : "◇ RULE REMINDER",
	);
	const rule = theme.bold(
		theme.fg("toolTitle", attributes.get("rule") || "Project rule"),
	);
	const status = theme.fg(
		"muted",
		interrupted ? "Stream interrupted" : "Stream continued",
	);
	const rows = [
		`${title}  ${rule}`,
		`${status}${path ? ` · ${theme.fg("dim", path)}` : ""}`,
	];
	const bodyRows = renderMarkdownLines(
		body,
		Math.max(1, width - 2),
		false,
		theme.fgRaw("systemText"),
		"",
	);
	for (const line of bodyRows) rows.push(`${theme.fg(tone, "│")} ${line}`);
	return rows.map(line => clampLineToWidth(line, Math.max(1, width)));
}
