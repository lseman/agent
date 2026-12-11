// ── run_code tool — model-written JavaScript that orchestrates other tools ───
// Runs the script in a QuickJS/WASM sandbox (one worker thread per execution,
// @logician/log-codemode) where the only capability is calling injected tools.
// Nested tool calls go through ctx.callTool — the same permissions, hooks, and
// budgets as top-level calls — and never enter the model context: only the
// script's output and return value do. This keeps fan-out work (read 40 files,
// filter, aggregate) to one round trip instead of forty.

import {
	CodemodeSandbox,
	type CodemodeStoreWrites,
	type CodemodeTool,
	renderDeclarations,
} from "@logician/log-codemode";
import type { Tool, ToolContext } from "@logician/log-core";

/** Sandbox deadline for one script; the tool timeout leaves room for teardown. */
const DEFAULT_SCRIPT_TIMEOUT_MS = 120_000;
const TOOL_TIMEOUT_MS = DEFAULT_SCRIPT_TIMEOUT_MS + 30_000;
/** Fallback cap on returned characters when the pipeline passes no budget. */
const DEFAULT_MAX_OUTPUT_CHARS = 40_000;

/** Tools scripts may never call: recursion guards and kernel-owned surfaces. */
const NOT_CALLABLE_FROM_SCRIPTS = new Set([
	"run_code",
	"eval",
	"workpool",
	"completion",
	"wait",
]);

export interface RunCodeToolOptions {
	/** Live tool list, read per call: MCP tools may register after construction. */
	getTools: () => Tool[];
	/** Sandbox deadline in ms (default 120s). */
	timeoutMs?: number;
}

function truncate(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const kept = Math.max(0, maxChars - 64);
	return `${text.slice(0, kept)}\n… [truncated ${text.length - kept} chars]`;
}

function formatOutputItems(
	items: Array<{ type: string; text?: string }>,
): string {
	return items
		.filter(item => item.type === "text" && item.text)
		.map(item => item.text as string)
		.join("\n");
}

function formatCalls(calls: Array<{ name: string; status: string }>): string {
	if (calls.length === 0) return "";
	const errors = calls.filter(call => call.status !== "ok").length;
	return `[run_code] ${calls.length} tool call${calls.length === 1 ? "" : "s"}, ${calls.length - errors} ok, ${errors} error${errors === 1 ? "" : "s"}`;
}

/** Merge a finished script's store() writes into the cross-run store. */
function applyStoreWrites(
	store: Record<string, unknown>,
	writes: CodemodeStoreWrites,
): void {
	for (const key of writes.delete) delete store[key];
	for (const [key, value] of Object.entries(writes.set)) store[key] = value;
}

/** Map registered tools to sandbox tools; every call flows through ctx.callTool. */
function bridgeTools(
	tools: Tool[],
	callTool: NonNullable<ToolContext["callTool"]>,
): CodemodeTool[] {
	return tools.map(tool => ({
		name: tool.name,
		description: tool.description,
		inputSchema: tool.parameters,
		execute: async (args: unknown, ctx) => {
			const result = await callTool(
				tool.name,
				(args ?? {}) as Record<string, unknown>,
				ctx.signal,
			);
			if (result.isError) throw new Error(result.content);
			return result.content;
		},
	}));
}

function buildDescription(callable: Tool[]): string {
	const declarations = renderDeclarations({
		tools: callable.map(tool => ({
			name: tool.name,
			description: tool.description,
			inputSchema: tool.parameters,
		})),
	});
	return (
		"Run JavaScript in a sandboxed QuickJS VM to orchestrate other tools in one " +
		"call — fan-out reads, filtering large outputs before they reach the context, " +
		"loops, and aggregation. Only the script's output and return value come back; " +
		"intermediate tool results stay inside the script.\n\n" +
		"The script sees:\n" +
		"- `tools.<name>(args)` — call a registered tool with an args object; resolves to the " +
		"tool's result as text. Tool errors throw.\n" +
		"- `text(str)` — emit a line of output; `console.log` works too.\n" +
		"- `return <value>` — the script's result (JSON-serializable).\n" +
		"- `ALL_TOOLS` — array of `{ name, description }` for every callable tool; filter it in-script to discover tools not listed above.\n" +
		"- `store(key, value)` / `load(key)` — persist small values across runs of this tool.\n\n" +
		"The script has NO filesystem, network, or Node access of its own — tools are the " +
		"only capability, and each call goes through normal permissions. Keep scripts " +
		"short-lived: a 120s deadline applies to the whole run.\n\n" +
		"Available tools:\n" +
		declarations
	);
}

export function createRunCodeTool(opts: RunCodeToolOptions): Tool {
	const { getTools, timeoutMs = DEFAULT_SCRIPT_TIMEOUT_MS } = opts;
	let descriptionCache: { names: string; text: string } | undefined;
	/** Values scripts persist with store(); fed back in on the next run of this tool. */
	const store: Record<string, unknown> = {};

	/** Callable set right now: live tool list minus recursion guards. */
	function callableTools(): Tool[] {
		return getTools().filter(tool => !NOT_CALLABLE_FROM_SCRIPTS.has(tool.name));
	}

	/** Rebuild the advertised declarations only when the callable set changes. */
	function currentDescription(): string {
		const callable = callableTools();
		const names = callable.map(tool => tool.name).join(",");
		if (descriptionCache?.names !== names) {
			descriptionCache = { names, text: buildDescription(callable) };
		}
		return descriptionCache.text;
	}

	const tool: Tool = {
		name: "run_code",
		label: "Run Code",
		hookAliases: ["RunCode"],
		executionMode: "sequential",
		timeoutMs: TOOL_TIMEOUT_MS,
		promptSnippet:
			"Run JavaScript that calls other tools in one shot (fan-out, filtering, aggregation)",
		promptGuidelines: [
			"Use run_code to fan out many tool calls, filter or aggregate large outputs inside the script, and loop — one round trip instead of dozens",
			"Prefer direct tool calls for single simple operations; reach for run_code when results feed each other or must be reduced before entering context",
		],
		// Lazy so the declarations reflect the live tool list, MCP additions included.
		get description() {
			return currentDescription();
		},
		parameters: {
			type: "object",
			properties: {
				code: {
					type: "string",
					description: "JavaScript source to run in the sandbox.",
				},
			},
			required: ["code"],
		},
		execute: async (args, ctx) => {
			const code = typeof args.code === "string" ? args.code : "";
			if (!code.trim()) return "Error: run_code requires non-empty 'code'.";
			if (!ctx.callTool)
				return "Error: nested tool execution is unavailable in this context.";

			const callable = callableTools();
			currentDescription(); // keep the cache warm for the next provider call

			const sandbox = new CodemodeSandbox({
				timeoutMs,
				tools: bridgeTools(callable, ctx.callTool),
			});
			try {
				const result = await sandbox.execute(code, {
					signal: ctx.signal,
					store,
				});
				const maxChars = ctx.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
				if (!result.ok) {
					const parts = [
						`run_code failed (${result.error.kind}): ${result.error.message}`,
					];
					if (result.error.stack) parts.push(result.error.stack);
					const partial = formatOutputItems(result.output);
					if (partial) parts.push(`--- output before failure ---\n${partial}`);
					const calls = formatCalls(result.calls);
					if (calls) parts.push(calls);
					return truncate(parts.join("\n"), maxChars);
				}
				applyStoreWrites(store, result.storeWrites);
				const parts: string[] = [];
				const text = formatOutputItems(result.output);
				if (text) parts.push(text);
				if (result.value !== undefined)
					parts.push(`return: ${JSON.stringify(result.value, null, 2)}`);
				const calls = formatCalls(result.calls);
				if (calls) parts.push(calls);
				if (parts.length === 0) return "Script finished with no output.";
				return truncate(parts.join("\n"), maxChars);
			} finally {
				await sandbox.close();
			}
		},
	};
	return tool;
}
