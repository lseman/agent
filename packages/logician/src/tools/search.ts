// ── grep tool ────────────────────────────────────────────────────────────────
// Search files using ripgrep (rg) with structured JSON output.
// Features: line/byte truncation, context lines, ignoreCase, case, literal mode,
// cross-line patterns, semicolon-delimited paths, file:LINE-RANGE selectors,
// shared skip pagination, AbortSignal support, structured ToolResult.

import type { Tool, ToolResult } from "../engine/index.ts";
import type { InternalUrlRouter } from "../resources/router.ts";
import {
	grepSchema,
	parseSearchArguments,
	prepareArguments,
} from "./search/arguments.ts";
import { runGrepSearch } from "./search/run.ts";
import { resolveSearchTargets } from "./search/targets.ts";

export type { SearchDetails } from "./search/output.ts";

export function createGrepTool(router?: InternalUrlRouter): Tool {
	return {
		readOnly: true,
		executionMode: "parallel",
		name: "grep",
		label: "Search Files",
		hookAliases: ["Grep"],
		description:
			"Search file contents for a pattern. Returns matching lines with file paths and line numbers. Defaults to 100 matches; use limit (up to 1000) and skip to paginate. Output is capped at 50KB and long lines at 500 chars. Semicolon-separated targets share one skip/limit budget. " +
			"path also accepts internal resource URLs (e.g. skill://name, memory://list) — resources backed by a real file are searched with full rg feature parity; others are searched in-process. A directory-shaped resource with no backing file is rejected.",
		promptSnippet:
			"Search file contents with pattern matching and line numbers",
		promptGuidelines: [
			"grep also accepts internal resource URLs (skill://, memory://, local://, ...) as path",
		],
		parameters: grepSchema,
		prepareArguments,
		execute: async (args, ctx): Promise<string | ToolResult> => {
			try {
				const parsed = parseSearchArguments(args);
				const targets = await resolveSearchTargets(parsed.path, ctx, router);
				return await runGrepSearch(
					targets,
					{
						...parsed,
						ignoreCase:
							parsed.case !== undefined
								? !parsed.case
								: (parsed.ignoreCase ?? false),
					},
					ctx,
				);
			} catch (error) {
				return {
					content: `Error: ${ctx.signal?.aborted ? "Command aborted" : error instanceof Error ? error.message : String(error)}`,
					isError: true,
				};
			}
		},
	};
}

export const grep = createGrepTool();
