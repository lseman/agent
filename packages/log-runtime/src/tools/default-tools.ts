import type { Tool, WebSearchConfig } from "@logician/log-core";
import type { BrowserManager } from "../features/browser/browser-manager.ts";
import { createBrowserTool } from "../features/browser/browser-tool.ts";
import {
	type CompletionToolDeps,
	createCompletionTool,
} from "../features/eval/completion-tool.ts";
import { createEvalTool } from "../features/eval/eval-tool.ts";
import type { KernelManager } from "../features/eval/kernel-manager.ts";
import { createWaitTool } from "../features/eval/wait-tool.ts";
import { createWorkpoolTool } from "../features/eval/workpool-tool.ts";
import { createHubTool } from "../features/hub/hub-tool.ts";
import {
	defaultHub,
	type HubProcessManager,
} from "../features/hub/process-manager.ts";
import type { LspClientPool } from "../features/lsp/lsp-client-pool.ts";
import { createLspTool } from "../features/lsp/lsp-tool.ts";
import type { MemoriamGateway } from "../features/memoriam/memoriam-gateway.ts";
import { createRetainTool } from "../features/memoriam/retain-tool.ts";
import type { TaskStore } from "../features/tasks/state.ts";
import type { ArtifactSource } from "../resources/artifact-manager.ts";
import { createInternalUrlRouter } from "../resources/default-router.ts";
import type { InternalUrlRouter } from "../resources/router.ts";
import { ast_edit } from "./ast-edit.ts";
import { ast_grep } from "./ast-grep-tool.ts";
import { createBashTool } from "./bash.ts";
import { getBuiltInTools } from "./builtin-blocks.ts";
import { edit } from "./edit-file.ts";
import { file_diff } from "./file-diff.ts";
import { git } from "./git.ts";
import { glob } from "./glob.ts";
import { manage_task } from "./manage-task.ts";
import { createReadTool } from "./read-file.ts";
import { OPTIONAL_CAPABILITIES } from "./registry.ts";
import { createRunCodeTool } from "./run-code.ts";
import { sandbox } from "./sandbox.ts";
import { createGrepTool } from "./search.ts";
import { reject, resolve } from "./support/resolve-tools.ts";
import { web_fetch } from "./web-fetch.ts";
import { createWebSearchTool } from "./web-search.ts";
import { createWriteTool } from "./write-file.ts";

// Default SearXNG instance assumed for local development.
export const DEFAULT_SEARXNG_URL = "http://localhost:8090";

export interface DefaultToolsOptions {
	resourceRouter?: InternalUrlRouter;
	artifacts?: ArtifactSource;
	// SearXNG config; defaults to DEFAULT_SEARXNG_URL when omitted.
	webSearch?: WebSearchConfig;
	graphicianEnabled?: boolean;
	// Pre-constructed kernel manager for eval/workpool tools.
	kernelManager?: KernelManager;
	completionConfig?: CompletionToolDeps["getConfig"];
	// Named processes belong to the owning runtime when supplied.
	hubManager?: HubProcessManager;
	// Pre-constructed browser manager for browser automation.
	browserManager?: BrowserManager;
	// Pre-constructed LSP client pool for language server queries.
	lspPool?: LspClientPool;
	// Whether to include the `todo` tool (default: true).
	todoEnabled?: boolean;
	taskStore?: TaskStore | undefined;
	// Memoriam gateway; when enabled, adds the `retain` tool. Requires sessionId.
	memoriam?: MemoriamGateway;
	sessionId?: () => string;
	// Live tool list for the `run_code` sandbox bridge; enables run_code when set.
	getTools?: () => Tool[];
}

// ── Core tools (top-level, always advertised to the provider) ────────────────

/** Tools that are always available as top-level function calls. */
const CORE_TOOL_NAMES = new Set<string>([
	"glob",
	"read",
	"grep",
	"edit",
	"ast_edit",
	"ast_grep",
	"write",
	"bash",
	"manage_task",
	"todo",
	"ask",
	"retain",
	"eval",
	"workpool",
	"completion",
	"wait",
	"graphician",
	"spawn_agent",
	"spawn_agents",
	"web_fetch",
	"web_search",
	"git",
	"run_code",
]);

/**
 * Extract only core tools from a tool array.
 */
export function filterCoreTools(tools: Tool[]): Tool[] {
	return tools.filter(t => CORE_TOOL_NAMES.has(t.name));
}

// ── Factory functions ─────────────────────────────────────────────────────────

/**
 * Build all default tools. Used by the ToolRouter for dispatch and TUI display.
 */
export function createDefaultTools(opts: DefaultToolsOptions = {}): Tool[] {
	const resources =
		opts.resourceRouter ?? createInternalUrlRouter([], opts.artifacts);
	const webSearch = opts.webSearch ?? { baseUrl: DEFAULT_SEARXNG_URL };
	const enabled: Record<string, boolean | undefined> = {
		graphician: opts.graphicianEnabled,
	};
	const optionalTools = OPTIONAL_CAPABILITIES.filter(
		cap => (enabled[cap.id] ?? cap.enabledByDefault) !== false,
	).map(cap => cap.tool);
	const tools: Tool[] = [
		glob,
		...optionalTools,
		createReadTool(resources),
		createGrepTool(resources),
		edit,
		ast_edit,
		ast_grep,
		createWriteTool(resources),
		file_diff,
		createBashTool(opts.artifacts),
		manage_task,
		sandbox,
		git,
		resolve,
		reject,
		...getBuiltInTools({
			todoEnabled: opts.todoEnabled,
			taskStore: opts.taskStore,
		}),
		web_fetch,
		...(opts.kernelManager
			? [
					createEvalTool({
						kernel: opts.kernelManager,
						artifacts: opts.artifacts,
					}),
					createWorkpoolTool({ kernel: opts.kernelManager }),
					createCompletionTool({
						kernel: opts.kernelManager,
						getConfig: opts.completionConfig,
					}),
					createWaitTool({ kernel: opts.kernelManager }),
				]
			: []),
		// ── Hub (named process lifecycle) ──────────────────────────────────
		createHubTool({ manager: opts.hubManager ?? defaultHub }),
		// ── Web search ──────────────────────────────────────────────────
		createWebSearchTool(webSearch),
		// ── Browser ─────────────────────────────────────────────────────
		...(opts.browserManager
			? [createBrowserTool({ manager: opts.browserManager })]
			: []),
		// ── LSP (language server protocol) ────────────────────────────────
		...(opts.lspPool ? [createLspTool(opts.lspPool)] : []),
		// ── Memoriam (long-term memory) ─────────────────────────────────
		...(opts.memoriam?.isEnabled() && opts.sessionId
			? [
					createRetainTool({
						gateway: opts.memoriam,
						sessionId: opts.sessionId,
					}),
				]
			: []),
		// ── Codemode (model-written JS orchestrating other tools) ────────
		...(opts.getTools ? [createRunCodeTool({ getTools: opts.getTools })] : []),
	];
	return tools;
}
