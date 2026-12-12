// ── Tool registry ──────────────────────────────────────────────────────────────────
// Manages tool registration and execution. Mirrors Python ToolRegistry.
// Adds opt-in LRU result caching (tools must set cacheable: true — most tools
// have side effects or time-varying output, so caching is never applied by
// default), a per-tool execution timeout, and a result size cap so a
// misbehaving tool (MCP/extension) cannot flood the conversation context.

import { statSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_TRUNCATION } from "../contracts/config.ts";
import type {
	AskUserContext,
	Tool,
	ToolCall,
	ToolContext,
	ToolResult,
} from "../contracts/messages.ts";
import { CancellationScope } from "../lifecycle/cancellation-scope.ts";
import {
	clearBashDebugger,
	getBashDebuggerReport,
	isBashDebuggerEnabled,
	logStage,
	setBashDebugger,
	setResult,
} from "./bash-debugger.ts";
import { parseToolInput } from "./internal/parser.ts";
import { normalizeProviderToolSchema } from "./provider-schema.ts";
import { ToolSearchIndex } from "./search-index.ts";
import { ToolResultCache } from "./tool-result-cache.ts";

/** Default cap on tool execution time. Tools can override via timeoutMs. */
const DEFAULT_TOOL_TIMEOUT_MS = 600_000;

/** Default cap on tool result size appended to context (~25k tokens). */
const DEFAULT_MAX_RESULT_CHARS = DEFAULT_TRUNCATION.toolResultMaxChars;

/** Name of the always-on tool used to resolve deferred tools' full schemas. */
const SEARCH_TOOLS_NAME = "search_tools";

/**
 * Tools whose full JSON schema is withheld from the provider request until
 * search_tools resolves them. MCP servers (playwright, github, ...) can each
 * contribute dozens of tools; shipping every schema on every turn regardless
 * of relevance is the actual context-bloat source, not the small built-in set.
 */
function isDeferredByDefault(tool: Tool): boolean {
	return tool.deferred ?? tool.origin?.kind === "mcp";
}

function truncateResultMiddle(
	text: string,
	maxChars: number,
	retentionNotice: string,
): string {
	if (text.length <= maxChars) return text;
	const half = Math.max(1, Math.floor((maxChars - 64) / 2));
	return (
		`${text.slice(0, half)}\n` +
		`...[tool result truncated: exceeded the ${maxChars}-char registry cap, ${text.length - half * 2} chars elided — ` +
		`this is separate from any pagination the tool itself supports; ` +
		`${retentionNotice}]...\n` +
		`${text.slice(-half)}`
	);
}

/** Common OS error codes translated into an actionable next step for the model. */
const ERROR_CODE_HINTS: Record<string, string> = {
	ENOENT: "the path doesn't exist — double-check it, e.g. with glob.",
	EACCES: "permission denied — check the path is within an allowed directory.",
	EISDIR: "that path is a directory, not a file.",
	ENOTDIR: "a parent segment of that path is a file, not a directory.",
	ETIMEDOUT:
		"the operation timed out — retry, or narrow the scope of the request.",
	ABORT_ERR: "the operation was aborted.",
};

/** Append an actionable hint for a recognized error code, if any. */
function describeToolError(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	const code = (error as NodeJS.ErrnoException).code;
	const hint = code ? ERROR_CODE_HINTS[code] : undefined;
	return hint ? `${error.message} — ${hint}` : error.message;
}

export interface PreparedToolCall {
	call: ToolCall;
	args: Record<string, unknown>;
	error?: string | undefined;
}

export interface ToolRegistryOptions {
	retainToolOutput?:
		| ((
				content: string,
				toolName: string,
		  ) => Promise<import("../contracts/messages.ts").ToolResource | undefined>)
		| undefined;
	cwd?: string | undefined;
	allowedPaths?: string[] | undefined;
	allowAllPaths?: boolean | undefined;
	signal?: AbortSignal | undefined;
	onQuestionRequest?:
		| ((ctx: AskUserContext, signal?: AbortSignal) => Promise<string>)
		| undefined;
	/** Cache for tool results (P0-1). Pass null to disable caching. */
	cache?: ToolResultCache | null | undefined;
	/** Loaded skills for skill:// URL resolution. */
	skills?: Array<{ name: string; content: string; path: string }> | undefined;
	/** Memoriam gateway for memory:// URL resolution. */
	memory?: {
		listObservations: (
			sessionId: string,
			limit: number,
		) => Promise<Array<{ id: string; content: string }>>;
		listMemories: (
			query?: Record<string, unknown>,
		) => Promise<Array<{ id: string; content: string }>>;
	};
	cacheSize?: number | undefined;
	/** TTL in milliseconds for the default cache. */
	cacheTtlMs?: number | undefined;
	/** Per-tool execution timeout (default 10 min). 0 disables. Tools override via timeoutMs. */
	defaultToolTimeoutMs?: number | undefined;
	/** Cap on result content appended to context (default 100k chars). 0 disables. */
	maxResultChars?: number | undefined;
}

export class ToolRegistry {
	private tools = new Map<string, Tool>();
	private ctx: ToolContext;
	private cache: ToolResultCache | null;
	private cwd: string;
	private defaultToolTimeoutMs: number;
	private maxResultChars: number;
	private readonly retainToolOutput: ToolRegistryOptions["retainToolOutput"];
	/** Deferred tool names resolved this session — get full schemas from here on. */
	private readonly searchIndex = new ToolSearchIndex();
	private resolvedDeferred = new Set<string>();
	private readonly registrations = new Map<string, symbol>();

	constructor(options?: ToolRegistryOptions) {
		this.ctx = options || {};
		this.retainToolOutput = options?.retainToolOutput;
		this.cwd = options?.cwd ?? process.cwd();
		this.cache =
			options && Object.hasOwn(options, "cache")
				? (options.cache ?? null)
				: new ToolResultCache(
						options?.cacheSize ?? 2000,
						options?.cacheTtlMs ?? 60_000,
					);
		this.defaultToolTimeoutMs =
			options?.defaultToolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
		this.maxResultChars = options?.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS;
	}

	register(tool: Tool): void {
		if (this.tools.get(tool.name) !== tool) {
			this.cache?.invalidateTool(tool.name);
			this.resolvedDeferred.delete(tool.name);
			this.registrations.set(tool.name, Symbol());
			this.tools.set(tool.name, tool);
			if (isDeferredByDefault(tool)) this.searchIndex.set(tool);
			else this.searchIndex.delete(tool.name);
		}
		if (isDeferredByDefault(tool) && !this.tools.has(SEARCH_TOOLS_NAME)) {
			this.tools.set(SEARCH_TOOLS_NAME, this.createSearchToolsTool());
		}
	}

	registerMany(tools: Tool[]): void {
		for (const tool of tools) {
			this.register(tool);
		}
	}

	/** Preserve discovery across a wiring refresh only for unchanged tools. */
	inheritDiscovery(previous: ToolRegistry): void {
		for (const name of previous.resolvedDeferred) {
			if (
				this.tools.has(name) &&
				this.tools.get(name) === previous.tools.get(name)
			)
				this.resolvedDeferred.add(name);
		}
	}

	private createSearchToolsTool(): Tool {
		return {
			name: SEARCH_TOOLS_NAME,
			description:
				"Look up additional tools (e.g. from connected MCP servers) by " +
				"keyword before using them — their full schemas aren't loaded " +
				"into context until requested here. Returns matching tool names " +
				"and descriptions; once returned, call them directly like any " +
				"other tool.",
			promptSnippet:
				"find and unlock additional tools (MCP, etc.) by keyword before calling them",
			parameters: {
				type: "object",
				properties: {
					limit: {
						type: "integer",
						minimum: 1,
						maximum: 20,
						description: "Maximum tools to load (default 5).",
					},
					query: {
						type: "string",
						description:
							"Keywords describing the capability you need, e.g. " +
							'"browser screenshot" or "github pull request".',
					},
				},
				required: ["query"],
			},
			readOnly: true,
			execute: async args => {
				const query = typeof args.query === "string" ? args.query : "";
				if (!query.trim() || query.length > 256)
					return {
						content: "Search query must contain 1–256 characters.",
						isError: true,
					};
				const limit = args.limit === undefined ? 5 : Number(args.limit);
				if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20)
					return {
						content: "Search limit must be an integer 1–20.",
						isError: true,
					};
				const matches = this.resolveDeferredTools(query, limit);
				if (matches.length === 0) {
					const remaining = this.deferredTools();
					return remaining.length > 0
						? `No matching tools for "${query}". Available: ${remaining
								.slice(0, 20)
								.map(tool => tool.name)
								.join(", ")}`
						: "No additional tools available.";
				}
				return matches
					.map(tool => `${tool.name}: ${tool.description.slice(0, 500)}`)
					.join("\n");
			},
		};
	}

	unregister(name: string): void {
		this.tools.delete(name);
		this.registrations.delete(name);
		this.cache?.invalidateTool(name);
		this.searchIndex.delete(name);
		this.resolvedDeferred.delete(name);
	}

	has(name: string): boolean {
		return this.tools.has(name);
	}

	get(name: string): Tool | undefined {
		return this.tools.get(name);
	}

	list(): Tool[] {
		return Array.from(this.tools.values());
	}

	/** Tools currently withheld from the provider request pending search_tools resolution. */
	private deferredTools(): Tool[] {
		return this.list().filter(
			tool =>
				isDeferredByDefault(tool) && !this.resolvedDeferred.has(tool.name),
		);
	}

	/**
	 * Keyword search over withheld tools' name/description/label. Matches are
	 * promoted to resolved (their full schema is included from the next
	 * toToolDefinitions() call on) and returned for the caller to report.
	 */
	resolveDeferredTools(query: string, limit = 5): Tool[] {
		const matches = this.searchIndex.search(
			query,
			Math.max(0, Math.min(20, limit)),
		);
		for (const tool of matches) this.resolvedDeferred.add(tool.name);
		return matches;
	}

	prepare(call: ToolCall): PreparedToolCall {
		return this.prepareCall(call, new Set());
	}

	private prepareCall(call: ToolCall, visited: Set<string>): PreparedToolCall {
		if (visited.has(call.name)) {
			return {
				call,
				args: {},
				error: `Error: Tool redirect cycle: ${call.name}`,
			};
		}
		visited.add(call.name);
		const tool = this.tools.get(call.name);
		if (!tool) {
			// Log debug for bash even when tool is unknown
			if (isBashDebuggerEnabled() && call.name === "bash") {
				logStage(call.id, call.name, 0, call.arguments);
			}
			return {
				call,
				args: parseToolInput(call.arguments),
				error: `Error: Unknown tool: ${call.name}`,
			};
		}

		try {
			// Stage 0: Log raw arguments from model
			if (isBashDebuggerEnabled() && call.name === "bash") {
				logStage(call.id, call.name, 0, call.arguments);
			}
			let args = parseToolInput(call.arguments);
			// Stage 1: Log after parseToolInput
			if (isBashDebuggerEnabled() && call.name === "bash") {
				logStage(call.id, call.name, 1, args);
			}
			if (tool.prepareArguments) {
				args = tool.prepareArguments(args);
			}
			// Stage 2: Log after prepareArguments
			if (isBashDebuggerEnabled() && call.name === "bash") {
				logStage(call.id, call.name, 2, args);
			}
			const target = tool.resolveCall?.(args);
			if (target) {
				return this.prepareCall(
					{
						...call,
						name: target.name,
						arguments: JSON.stringify(target.arguments),
					},
					visited,
				);
			}
			return {
				call: { ...call, arguments: JSON.stringify(args) },
				args,
			};
		} catch (_e: unknown) {
			const error = _e as Error;
			return {
				call,
				args: parseToolInput(call.arguments),
				error: `Error preparing ${call.name}: ${error.message}`,
			};
		}
	}

	async execute(
		call: ToolCall,
		context?: ToolContext,
		preparedArgs?: Record<string, unknown>,
	): Promise<ToolResult> {
		const ownerSignal = this.ctx.signal;
		const callSignal = context?.signal;
		const parentSignal =
			ownerSignal && callSignal && ownerSignal !== callSignal
				? AbortSignal.any([ownerSignal, callSignal])
				: (callSignal ?? ownerSignal);
		if (parentSignal?.aborted)
			return {
				content: `Error executing ${call.name}: ${describeToolError(parentSignal.reason ?? new Error("Operation aborted"))}`,
				isError: true,
			};
		if (preparedArgs === undefined) {
			const prepared = this.prepare(call);
			if (prepared.error) {
				if (call.name === "bash") setResult(call.id, prepared.error);
				return { content: prepared.error, isError: true };
			}
			call = prepared.call;
			preparedArgs = prepared.args;
		}
		const tool = this.tools.get(call.name);
		if (!tool) {
			return { content: `Error: Unknown tool: ${call.name}` };
		}

		const registration = this.registrations.get(call.name);
		const args = preparedArgs ?? this.prepare(call).args;
		// Stage 3: Record the actual execution arguments, including pre-prepared calls.
		if (isBashDebuggerEnabled() && call.name === "bash") {
			logStage(call.id, call.name, 3, args);
		}

		// ── Cache lookup — opt-in only. Tools with side effects (edits, bash,
		// read's read-tracking) or time-varying output must never be
		// served from cache, so caching requires an explicit cacheable: true.
		const useCache =
			this.cache !== null &&
			tool.cacheable === true &&
			!call.arguments?.includes("__nocache__");
		if (useCache) {
			const cached = this.cache?.get(
				call.name,
				JSON.stringify(args),
				this.extractMtimeKey(call.name, args) ?? undefined,
			);
			if (cached) {
				return {
					content: cached.result,
					isError: cached.explicitIsError,
					details: cached.details,
					terminate: cached.terminate,
				};
			}
		}

		try {
			const timeoutMs =
				tool.resolveTimeoutMs?.(args) ??
				tool.timeoutMs ??
				this.defaultToolTimeoutMs;
			const executionScope = new CancellationScope({
				operation: `tool ${call.name}`,
				parent: parentSignal,
				timeoutMs,
			});
			let acceptingUpdates = true;
			let raw: string | ToolResult;
			const onUpdate = context?.onUpdate ?? this.ctx.onUpdate;
			try {
				raw = await executionScope.run(signal =>
					tool.execute(args, {
						...this.ctx,
						...context,
						signal,
						onCleanup: cleanup => executionScope.addCleanup(cleanup),
						onUpdate: partial => {
							if (acceptingUpdates && !signal.aborted) onUpdate?.(partial);
						},
					}),
				);
			} finally {
				acceptingUpdates = false;
			}
			parentSignal?.throwIfAborted();
			// Explicit structured status is authoritative. Only legacy string results
			// beginning with Error: use the compatibility adapter; never scan body text.
			const result: ToolResult =
				typeof raw === "string"
					? { content: raw, ...(/^Error:/i.test(raw) ? { isError: true } : {}) }
					: { ...raw };

			// Cap result size so a misbehaving tool cannot flood the context.
			if (
				this.maxResultChars > 0 &&
				result.content.length > this.maxResultChars
			) {
				const fullContent = result.content;
				let resource = result.details?.resource;
				if (!resource && this.retainToolOutput) {
					try {
						resource = await this.retainToolOutput(fullContent, call.name);
					} catch {
						/* Retention must not turn a successful operation into a failure. */
					}
				}
				result.details = {
					...result.details,
					...(resource ? { resource } : {}),
					truncation: {
						...(typeof result.details?.truncation === "object" &&
						result.details.truncation !== null
							? result.details.truncation
							: {}),
						truncated: true,
						totalChars: fullContent.length,
						maxChars: this.maxResultChars,
					},
				};
				result.content = truncateResultMiddle(
					result.content,
					this.maxResultChars,
					resource
						? `Full output: ${resource.uri}. Read with offset/limit.`
						: "Full output was not retained; rerun with narrower arguments.",
				);
			}

			if (
				useCache &&
				!result.isError &&
				this.registrations.get(call.name) === registration
			) {
				this.cache?.putResult(
					call.name,
					JSON.stringify(args),
					result,
					this.extractMtimeKey(call.name, args) ?? undefined,
				);
			}

			if (call.name === "bash") setResult(call.id, result.content);
			return result;
		} catch (_e: unknown) {
			const error = _e;
			if (isBashDebuggerEnabled() && call.name === "bash") {
				setResult(
					call.id,
					`Error executing ${call.name}: ${describeToolError(error)}`,
				);
			}
			return {
				content: `Error executing ${call.name}: ${describeToolError(error)}`,
				isError: true,
			};
		}
	}

	/** Extract mtime-based cache key for file-based tools. Returns null for non-file tools. */
	private extractMtimeKey(
		toolName: string,
		args: Record<string, unknown>,
	): string | null {
		const paths: string[] = [];

		if (
			toolName === "read" ||
			toolName === "edit" ||
			toolName === "write" ||
			toolName === "file_diff"
		) {
			const p = args.path;
			if (typeof p === "string") paths.push(p);
		} else if (toolName === "glob") {
			// Only a bare directory/file path (list_files's old shape) has a
			// single meaningful mtime to key on. A glob-pattern path (e.g.
			// "src/**/*.ts") isn't a real file — statSync below would always
			// fail and fall back to the "0" sentinel, making every such call
			// collide on the same cache key regardless of what changed on disk.
			const p = args.path;
			if (typeof p === "string" && !/[*?[\]{}]/.test(p)) paths.push(p);
		}

		if (paths.length === 0) return null;

		// Build mtime-based key: "mtime:<file1>:<file2>:..."
		const mtimeParts: string[] = [];
		for (const p of paths) {
			try {
				const absolute = resolve(this.cwd, p);
				const st = statSync(absolute);
				mtimeParts.push(`${st.mtimeMs}`);
			} catch (_e: unknown) {
				// File doesn't exist — use "0" as sentinel
				mtimeParts.push("0");
			}
		}
		return `mtime:${mtimeParts.join(":")}`;
	}

	/** Get cache statistics for observability. */
	getCacheStats() {
		return this.cache ? this.cache.stats() : null;
	}

	/** Clear the tool result cache. */
	clearCache() {
		this.cache?.clear();
	}

	// ── Bash debugger API ───────────────────────────────────────────────────────
	/** Get a report of recent bash tool call traces. */
	getBashDebuggerReport(limit: number = 10): string {
		return getBashDebuggerReport(limit);
	}

	/** Enable or disable bash debugging. */
	setBashDebugger(on: boolean): void {
		setBashDebugger(on);
	}

	toToolDefinitions(): Record<string, unknown>[] {
		// Deferred, unresolved tools are excluded from the request entirely —
		// the always-on search_tools tool (auto-registered with the first
		// deferred tool) advertises them and promotes matches into this
		// array once the model asks by name/topic.
		const deferredNames = new Set(this.deferredTools().map(tool => tool.name));
		return this.list()
			.filter(tool => !deferredNames.has(tool.name))
			.map(tool => {
				const fn: Record<string, unknown> = {
					name: tool.name,
					description: tool.description,
					parameters: normalizeProviderToolSchema(tool.parameters),
				};
				if (tool.promptSnippet) fn.promptSnippet = tool.promptSnippet;
				if (tool.label) fn.label = tool.label;
				return { type: "function" as const, function: fn };
			});
	}

	/** Return tool info for system prompt tool list section. */
	toolSnippets(): Record<string, string> {
		const snippets: Record<string, string> = {};
		for (const tool of this.list()) {
			if (tool.promptSnippet) {
				snippets[tool.name] = tool.promptSnippet;
			}
		}
		return snippets;
	}

	/** Return tool-level guidelines for system prompt. */
	toolGuidelines(): string[] {
		const guidelines: string[] = [];
		for (const tool of this.list()) {
			if (tool.promptGuidelines) {
				guidelines.push(...tool.promptGuidelines);
			}
		}
		return guidelines;
	}

	/** Clear all bash debug entries. */
	clearBashDebugger(): void {
		clearBashDebugger();
	}
}
