import type { ToolResult } from "../../engine/index.ts";
import {
	formatSize,
	truncateHead,
	truncateLine,
} from "../../utilities/truncate.ts";

export interface SearchDetails {
	truncation?: { truncated: boolean; maxBytes?: number };
	matchLimitReached?: number;
	linesTruncated?: boolean;
	[key: string]: unknown;
}

export interface ContextLine {
	lineNumber: number;
	line: string;
}
export interface RawGrepMatch {
	filePath: string;
	lineNumber: number;
	line?: string | undefined;
	contextBefore?: ContextLine[] | undefined;
	contextAfter?: ContextLine[] | undefined;
	truncated?: boolean | undefined;
}

/** A bounded backend page; skipped counts matching rows consumed before it. */
export interface SearchPage {
	matches: RawGrepMatch[];
	limitReached: boolean;
	skipped: number;
}

/** Render backend-provided lines; presentation never reads the source file. */
export function buildGrepOutput(
	matches: RawGrepMatch[],
	matchLimitReached: boolean,
	effectiveLimit: number,
	formatPath: (filePath: string) => string,
): string | ToolResult {
	const outputLines: string[] = [];
	let linesTruncated = false;
	for (const match of matches) {
		const label = formatPath(match.filePath);
		const append = (line: ContextLine, matched: boolean) => {
			const { text, wasTruncated } = truncateLine(
				line.line.replace(/\r/g, "").replace(/\n$/, ""),
			);
			linesTruncated ||= wasTruncated || match.truncated === true;
			outputLines.push(
				matched
					? `${label}:${line.lineNumber}: ${text}`
					: `${label}-${line.lineNumber}- ${text}`,
			);
		};
		for (const line of match.contextBefore ?? []) append(line, false);
		append({ lineNumber: match.lineNumber, line: match.line ?? "" }, true);
		for (const line of match.contextAfter ?? []) append(line, false);
	}
	const truncation = truncateHead(outputLines.join("\n"));
	let output = truncation.content;
	if (!output) return "No matches found.";
	const details: SearchDetails = {};
	const notices: string[] = [];
	if (matchLimitReached) {
		notices.push(
			`${effectiveLimit} matches limit reached. Use skip to continue or refine the search`,
		);
		details.matchLimitReached = effectiveLimit;
	}
	if (truncation.truncated) {
		notices.push(`${formatSize(truncation.maxBytes)} limit`);
		details.truncation = { truncated: true, maxBytes: truncation.maxBytes };
	}
	if (linesTruncated) {
		notices.push("some lines truncated");
		details.linesTruncated = true;
	}
	if (notices.length) output += `\n\n[${notices.join(". ")}]`;
	return { content: output, details };
}
