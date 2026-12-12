// ── Syntax highlighter ────────────────────────────────────────────────────────
// Wraps emphasize with common coding grammars and selected additional languages.
// Auto-detection is bounded; unknown or oversized inputs remain plain code.

import {
	type AutoOptions,
	all,
	common,
	createEmphasize,
	type Result,
	type Sheet,
} from "emphasize";

function color(index: number, text: string): string {
	const open = `\x1b[38;5;${index}m`;
	// Restore the parent's color after nested highlighted spans close.
	return `${open}${text.replaceAll("\x1b[39m", open)}\x1b[39m`;
}

// ANSI sheet: maps highlight.js token classes to 256-color ANSI sequences.
// Designed for dark terminals — high contrast, readable at any size.
const DARK_SHEET: Record<string, (t: string) => string> = {
	// Keywords (import, export, const, function, return, etc.)
	keyword: t => color(141, t), // cyan
	// Strings (quotes, template literals)
	string: t => color(114, t), // green
	// Comments
	comment: t => color(245, t), // grey
	// Numbers
	number: t => color(179, t), // gold
	// Functions
	function: t => color(111, t), // bright green
	// Class names
	"class name": t => color(81, t), // cyan
	// Built-in types
	built_in: t => color(220, t), // yellow
	// Literals (true, false, null, undefined)
	literal: t => color(180, t), // gold
	// Punctuation
	punctuation: t => color(244, t), // dark grey
	// Operators
	operator: t => color(147, t), // periwinkle
	// Regular expressions
	regex: t => color(208, t), // orange
	// Template expressions
	"template expression": t => color(147, t), // periwinkle
	attr: t => color(215, t),
	name: t => color(81, t),
	regexp: t => color(208, t),
	// Attributes (HTML/XML)
	attribute: t => color(215, t), // gold
	// Doctypes
	doctype: t => color(245, t), // grey
	// XML tags
	"xml tag": t => color(141, t), // cyan
	// Properties
	property: t => color(111, t), // bright green
	// Meta
	meta: t => color(245, t), // grey
	// Shebang
	shebang: t => color(245, t), // grey
	// Subst (template substitutions)
	subst: t => color(208, t), // orange
	// Symbol
	symbol: t => color(179, t), // gold
	// Type
	type: t => color(81, t), // cyan
	// Params
	params: t => color(250, t), // plain parameters
	// Title
	title: t => color(111, t), // bright green
	class_: t => color(81, t),
	function_: t => color(111, t),
	constant_: t => color(180, t),
	// Section
	section: t => color(81, t), // cyan
	// Link
	link: t => color(111, t), // bright green
	// Code
	code: t => color(114, t), // green
	// Additions
	addition: t => color(120, t), // green
	// Deletions
	deletion: t => color(196, t), // red
};

// Common grammars plus infrastructure and application languages.
const GRAMMARS = {
	...common,
	nix: all.nix,
	dart: all.dart,
	dockerfile: all.dockerfile,
	cmake: all.cmake,
};

let instance: ReturnType<typeof createEmphasize> | undefined;
try {
	instance = createEmphasize(GRAMMARS);
} catch {
	/* Plain code remains available. */
}

const LANGUAGE_ALIASES: Record<string, string> = {
	"c++": "cpp",
	"c#": "csharp",
	shellscript: "bash",
	svelte: "xml",
	vue: "xml",
	astro: "xml",
	text: "plaintext",
	txt: "plaintext",
	none: "plaintext",
};
function normalizeLanguage(value: string): string {
	const name = value.trim().toLowerCase();
	return LANGUAGE_ALIASES[name] ?? name;
}

export interface HighlightResult {
	/** Highlighted text with ANSI sequences. */
	value: string;
	/** Detected language name (undefined if auto-detect failed). */
	language?: string;
}

// A TUI turn re-renders its whole transcript on every streamed chunk (see
// TranscriptDisplay's per-turn cache in apps/tui), which re-runs this
// highlighter over every code fence in that turn every time — including
// fences that finished streaming turns ago and whose content hasn't changed
// since. Highlighting is a pure function of (code, language), so a small
// bounded cache turns "already-closed code block" back into an O(1) hit
// instead of a full re-parse on every subsequent chunk of the same turn.
const HIGHLIGHT_CACHE_MAX = 200;
const HIGHLIGHT_CACHE_CHARACTERS = 2_000_000;
const MAX_AUTO_HIGHLIGHT_CHARACTERS = 12_000;
const MAX_HIGHLIGHT_CHARACTERS = 200_000;
let cachedCharacters = 0;
const highlightCache = new Map<string, HighlightResult>();

function cacheGet(key: string): HighlightResult | undefined {
	const hit = highlightCache.get(key);
	if (hit === undefined) return undefined;
	// Refresh insertion order so recently-used entries survive eviction.
	highlightCache.delete(key);
	highlightCache.set(key, hit);
	return hit;
}

function cacheSet(key: string, value: HighlightResult): void {
	const size = key.length + value.value.length;
	if (size > HIGHLIGHT_CACHE_CHARACTERS) return;
	while (
		highlightCache.size >= HIGHLIGHT_CACHE_MAX ||
		cachedCharacters + size > HIGHLIGHT_CACHE_CHARACTERS
	) {
		const oldest = highlightCache.keys().next().value;
		if (oldest === undefined) break;
		const entry = highlightCache.get(oldest);
		if (entry) cachedCharacters -= oldest.length + entry.value.length;
		highlightCache.delete(oldest);
	}
	highlightCache.set(key, value);
	cachedCharacters += size;
}

/**
 * Highlight code with auto-detection. Falls back to plain text.
 */
export function highlightAuto(code: string): HighlightResult {
	const key = `auto ${code}`;
	const cached = cacheGet(key);
	if (cached) return cached;
	const opts: AutoOptions = { sheet: DARK_SHEET as Sheet };
	if (!instance || code.length > MAX_AUTO_HIGHLIGHT_CHARACTERS)
		return { value: code };
	let result: Result;
	try {
		result = instance.highlightAuto(code, opts);
	} catch {
		return { value: code };
	}
	const out: HighlightResult = {
		value: result.value ?? code,
		language: result.language,
	};
	cacheSet(key, out);
	return out;
}

/**
 * Highlight code for a specific language. Falls back to plain text.
 */
export function highlight(code: string, language: string): HighlightResult {
	language = normalizeLanguage(language);
	const key = `${language} ${code}`;
	const cached = cacheGet(key);
	if (cached) return cached;
	if (
		!instance ||
		code.length > MAX_HIGHLIGHT_CHARACTERS ||
		!instance.registered(language)
	)
		return { value: code };
	let result: Result;
	try {
		result = instance.highlight(language, code, DARK_SHEET as Sheet);
	} catch {
		return { value: code };
	}
	const out: HighlightResult = {
		value: result.value ?? code,
		language: result.language,
	};
	cacheSet(key, out);
	return out;
}
