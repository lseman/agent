import path from "node:path";
import { readBoundedTextFile } from "../../resources/bounded-text-file.ts";
import { loadNative } from "../../utilities/native-addon.ts";
import { DEFAULT_LIMIT } from "./arguments.ts";
import type { RawGrepMatch, SearchPage } from "./output.ts";

/** Size hint for the native engine's prefix policy; result metadata remains authoritative. */
export const NATIVE_FILE_BYTES = 4 * 1024 * 1024;

// The native offset skips the context group preceding the first selected match.
// Recover just that window, not an array of every line in the source file.
function attachLeadingContext(
	match: RawGrepMatch,
	text: string,
	firstLine: number,
): void {
	const lines = text.split("\n");
	if (text.endsWith("\n")) lines.pop();
	match.contextBefore = [];
	match.contextAfter = [];
	for (let index = 0; index < lines.length; index++) {
		const lineNumber = firstLine + index;
		const row = { lineNumber, line: lines[index] ?? "" };
		if (lineNumber < match.lineNumber) match.contextBefore.push(row);
		else if (lineNumber > match.lineNumber) match.contextAfter.push(row);
	}
}

function stringLineWindow(text: string, offset: number, count: number): string {
	let start = 0;
	for (let line = 0; line < offset; line++) {
		const newline = text.indexOf("\n", start);
		if (newline < 0) return "";
		start = newline + 1;
	}
	let end = start;
	for (let line = 0; line < count; line++) {
		const newline = text.indexOf("\n", end);
		if (newline < 0) return text.slice(start);
		if (line + 1 === count) return text.slice(start, newline);
		end = newline + 1;
	}
	return "";
}

/**
 * Search in-memory content using the native grep engine (PCRE2-backed).
 * Replaces the old JS-only regex search.
 */
export async function searchInMemoryContent(
	content: string,
	displayLabel: string,
	opts: {
		pattern: string;
		ignoreCase?: boolean | undefined;
		literal?: boolean | undefined;
		context?: number | undefined;
		limit?: number | undefined;
		skip?: number | undefined;
	},
): Promise<SearchPage> {
	const { pattern, ignoreCase, literal, context, limit, skip } = opts;
	const searchPattern = literal
		? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
		: pattern;

	const native = await loadNative();
	const result = native.search(content, {
		pattern: searchPattern,
		ignoreCase,
		context: context ?? 0,
		multiline: pattern.includes("\\n"),
		maxColumns: 2003,
		maxCount: limit ?? DEFAULT_LIMIT,
		offset: skip ?? 0,
	});

	if (result.error) throw new Error(result.error);

	const matches: RawGrepMatch[] = result.matches.map(match => ({
		...match,
		filePath: displayLabel,
		contextBefore: match.contextBefore ?? [],
		contextAfter: match.contextAfter ?? [],
	}));
	const first = matches[0];
	if (first && (skip ?? 0) > 0 && (context ?? 0) > 0) {
		const start = Math.max(1, first.lineNumber - (context ?? 0));
		attachLeadingContext(
			first,
			stringLineWindow(
				content,
				start - 1,
				first.lineNumber + (context ?? 0) - start + 1,
			),
			start,
		);
	}
	return {
		matches,
		limitReached: result.limitReached,
		skipped: Math.min(skip ?? 0, result.matchCount),
	};
}

/**
 * Search a single directory or file using the native grep engine
 * (ripgrep-equivalent, PCRE2-backed, parallel-streaming). Ported from
 * oh-my-pi's crates/pi-natives/src/grep.rs.
 */
export async function runSinglePathGrep(opts: {
	pattern: string;
	searchPath: string;
	glob?: string | undefined;
	effectiveIgnoreCase: boolean;
	literal?: boolean | undefined;
	hasCrossLine: boolean;
	effectiveLimit: number;
	effectiveSkip: number;
	contextValue: number;
	isDirectory: boolean;
	signal?: AbortSignal | undefined;
}): Promise<SearchPage | undefined> {
	const {
		pattern,
		searchPath,
		glob,
		effectiveIgnoreCase,
		literal,
		hasCrossLine,
		effectiveLimit,
		effectiveSkip,
		contextValue,
	} = opts;

	// Native grep has no literal/fixed-strings flag; escape like the
	// in-memory search path already does.
	const searchPattern = literal
		? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
		: pattern;

	const isDir = opts.isDirectory;

	const native = await loadNative();
	const result = await native.grep({
		pattern: searchPattern,
		path: searchPath,
		...(glob !== undefined ? { glob } : {}),
		ignoreCase: effectiveIgnoreCase,
		multiline: hasCrossLine,
		hidden: true,
		gitignore: true,
		maxCount: effectiveLimit,
		offset: effectiveSkip,
		context: contextValue,
		maxColumns: 2003,
		signal: opts.signal,
	});
	if (
		(result.prefixLimited || (result.skippedOversized ?? 0) > 0) &&
		!result.limitReached
	)
		return undefined;

	// Directory searches return root-relative paths; file/context lookups
	// need real filesystem paths.
	const matches: RawGrepMatch[] = result.matches.map(m => ({
		filePath: isDir ? path.join(searchPath, m.path) : m.path,
		lineNumber: m.lineNumber,
		line: m.line,
		contextBefore: m.contextBefore ?? [],
		contextAfter: m.contextAfter ?? [],
		truncated: m.truncated,
	}));
	const first = matches[0];
	if (!isDir && first && effectiveSkip > 0 && contextValue > 0) {
		const start = Math.max(1, first.lineNumber - contextValue);
		const text = await readBoundedTextFile(
			searchPath,
			8 * 1024 * 1024,
			{ offset: start - 1, limit: first.lineNumber + contextValue - start + 1 },
			opts.signal,
		);
		attachLeadingContext(first, text, start);
	}

	return {
		matches,
		limitReached: result.limitReached ?? false,
		skipped: Math.min(effectiveSkip, result.totalMatches),
	};
}
