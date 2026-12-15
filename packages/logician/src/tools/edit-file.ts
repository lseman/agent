// ── edit tool ────────────────────────────────────────────────────────────────────
// Edit file contents with exact text replacement. Supports both single old_text/new_text
// and multi-edit arrays, plus replaceAll for renames. Matching (exact, then fuzzy) runs
// through @logician/log-natives' pi_edit engine (oh-my-pi's "replace" mode) rather than a
// local reimplementation — the same engine that ports pi's own edit tool. BOM handling and
// line-ending preservation happen inside that engine.

import type { Tool, ToolResult } from "../engine/index.ts";
import { defaultEditOperations } from "../utilities/helpers.ts";
import { ensureInsideCwd, resolveReadPath } from "../utilities/path-utils.ts";
import {
	hasBeenRead,
	isStaleSinceRead,
	refreshAfterWrite,
} from "../utilities/read-tracker.ts";
import { createMutationSession } from "./mutation/session.ts";
import { checkFileParse } from "./support/auto-repair.ts";
import { createEditStore } from "./support/edit-store.ts";
import { withFileMutationQueue } from "./support/mutation-queue.ts";
import {
	combineMutationReceipts,
	type Edit,
	runNativeHashlineEdit,
	runNativeReplaceEdit,
} from "./support/native-edit.ts";

export type { Edit } from "./support/native-edit.ts";

// ============================================================================
// Schema & argument normalization
// ============================================================================

// Keep the patch syntax available without loading the native addon.
const HASHLINE_INPUT_DESCRIPTION = `Alternative to edits[]. Start with [path#TAG] from the latest read/search of this file. Use only displayed original lines. Keep unrelated lines out of ranges and refresh anchors after edits.
PUT N.=M: replaces lines N through M. PUT N*: replaces a block. PUT <N: or PUT >N: inserts before or after a line (>N* after a block, >$ at EOF). Follow each colon with +TEXT rows, including + for blank lines.
CUT N.=M or CUT N* captures and deletes. Append @name to save across calls. PUT <N @name or PUT >N @name pastes. REM deletes the file. MV dest renames it.
Example:
[greet.py#A1B2]
PUT 1.=1:
+print("Hi")`;

const editSchema = {
	type: "object",
	properties: {
		path: {
			type: "string",
			description: "File path to edit (relative or absolute)",
		},
		edits: {
			type: "array",
			description:
				"Exact text replacements. Each must match a unique, " +
				"non-overlapping region of the original file. " +
				"If two changes touch the same block, merge them into one edit.",
			items: {
				type: "object",
				properties: {
					oldText: {
						type: "string",
						description: "Exact text to find and replace",
					},
					newText: { type: "string", description: "Replacement text" },
					replaceAll: {
						type: "boolean",
						description:
							"Replace every occurrence of oldText instead of requiring uniqueness. " +
							"Use for renaming a symbol throughout the file.",
					},
				},
			},
		},
		input: {
			type: "string",
			description: HASHLINE_INPUT_DESCRIPTION,
		},
	},
	required: ["path"],
} as const;
function prepareArguments(raw: unknown): Record<string, unknown> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const args = raw as Record<string, unknown>;

	const path =
		(typeof args.path === "string" && args.path) ||
		(typeof args.file_path === "string" && args.file_path) ||
		"";

	const oldText =
		(typeof args.oldText === "string" && args.oldText) ||
		(typeof args.old_text === "string" && args.old_text) ||
		(typeof args.oldString === "string" && args.oldString) ||
		"";
	const newText =
		(typeof args.newText === "string" && args.newText) ||
		(typeof args.new_text === "string" && args.new_text) ||
		(typeof args.newString === "string" && args.newString) ||
		"";
	const topReplaceAll = args.replaceAll === true || args.replace_all === true;

	let rawEdits = args.edits;
	if (typeof rawEdits === "string") {
		try {
			const parsed = JSON.parse(rawEdits);
			if (Array.isArray(parsed)) rawEdits = parsed;
		} catch (_e: unknown) {
			// Leave as-is
		}
	}

	const edits: Edit[] = [];
	if (oldText) {
		edits.push({ oldText, newText, replaceAll: topReplaceAll });
	}
	if (Array.isArray(rawEdits)) {
		for (const item of rawEdits) {
			if (!item || typeof item !== "object") continue;
			const e = item as Record<string, unknown>;
			const eOld =
				(typeof e.oldText === "string" && e.oldText) ||
				(typeof e.old_text === "string" && e.old_text) ||
				"";
			const eNew =
				(typeof e.newText === "string" && e.newText) ||
				(typeof e.new_text === "string" && e.new_text) ||
				"";
			if (eOld) {
				edits.push({
					oldText: eOld,
					newText: eNew,
					replaceAll: e.replaceAll === true || e.replace_all === true,
				});
			}
		}
	}

	const input =
		typeof args.input === "string" && args.input ? args.input : undefined;
	return { path, edits, input };
}

// ============================================================================
// Tool definition
// ============================================================================

export const edit: Tool = {
	name: "edit",
	executionMode: "parallel",
	label: "Edit File",
	hookAliases: ["Edit"],
	description:
		"Read the file first. Supply either edits[] or a line-anchored input patch. Stale reads are rejected.",
	promptSnippet:
		"Edit files using exact text replacement with precise matching",
	promptGuidelines: [
		"Use edit for surgical edits; keep oldText unique in the file, or set replaceAll for renames",
	],
	parameters: editSchema,
	prepareArguments,
	execute: async (args: Record<string, unknown>, ctx): Promise<ToolResult> => {
		const path = String(args.path ?? "");
		const edits = (args.edits as Edit[]) || [];
		const input = String(args.input ?? "");

		if (!path) {
			return { content: "Error: edit requires a path.", isError: true };
		}

		if (input && edits.length > 0)
			return {
				content: "Error: Use either input or text edits, not both.",
				isError: true,
			};
		if (!input && edits.length === 0) {
			return {
				content: "Error: Provide oldText/newText or edits[].",
				isError: true,
			};
		}
		const resolved = resolveReadPath(path, ctx.cwd || process.cwd());
		ensureInsideCwd(ctx.cwd, resolved, ctx.allowedPaths, ctx.allowAllPaths);

		try {
			await defaultEditOperations.access(resolved);
		} catch (error: unknown) {
			const errorMessage =
				error instanceof Error && "code" in error
					? `Error code: ${(error as { code: string }).code}`
					: String(error);
			return {
				content: `Could not edit file: ${path}. ${errorMessage}.`,
				isError: true,
			};
		}

		if (!hasBeenRead(resolved)) {
			return {
				content:
					`${resolved} has not been read yet. ` +
					"Read it with read before editing.",
				isError: true,
			};
		}
		const store = createEditStore();
		const mutation = createMutationSession(store, ctx.cwd || process.cwd(), {
			allowedPaths: ctx.allowedPaths,
			allowAllPaths: ctx.allowAllPaths,
			signal: ctx.signal,
		});

		return withFileMutationQueue(resolved, ctx.signal, async () => {
			if (isStaleSinceRead(resolved)) {
				return {
					content:
						`${resolved} has been modified since it was last read. ` +
						"Read it again before editing.",
					isError: true,
				};
			}
			if (input) {
				const result = await runNativeHashlineEdit(
					input,
					resolved,
					ctx.cwd || process.cwd(),
					mutation,
				);
				const receipt = combineMutationReceipts(result.receipts);
				if (result.error)
					return {
						content: `Error: ${result.error}`,
						isError: true,
						details: { mutation: receipt },
					};
				if (!result.applied) {
					const noopWarning = store.recordNoop(resolved);
					if (noopWarning)
						return {
							content: noopWarning,
							isError: false,
							details: { mutation: receipt },
						};
					return {
						isError: false,
						content:
							"No changes made: hashline edits matched the current content.",
						details: { mutation: receipt },
					};
				}
				store.recordSuccess(resolved);
				refreshAfterWrite(resolved);
				// Auto-recovery: check parse after edit
				const hashlineParseError = await checkFileParse(resolved);
				if (hashlineParseError) {
					return {
						content:
							`Applied ${result.linesChanged} line change(s) across ${result.filesAffected} file(s).\n` +
							`\n⚠ Parse error detected after edit: ${hashlineParseError}` +
							(result.diff ? `\n\nDiff:\n${result.diff}` : ""),
						isError: true,
						details: {
							mutation: receipt,
							diff: result.diff,
							linesChanged: result.linesChanged,
							filesAffected: result.filesAffected,
							parseError: true,
						},
					};
				}
				return {
					isError: false,
					content:
						`Applied ${result.linesChanged} line change(s) across ${result.filesAffected} file(s).` +
						(result.diff ? `\n\nDiff:\n${result.diff}` : ""),
					details: {
						mutation: receipt,
						diff: result.diff,
						linesChanged: result.linesChanged,
						filesAffected: result.filesAffected,
					},
				};
			}
			const native = await runNativeReplaceEdit(
				resolved,
				edits,
				ctx.cwd || process.cwd(),
				mutation,
			);
			refreshAfterWrite(resolved);

			if (native.error)
				return {
					content: `Error: ${native.error}`,
					isError: true,
					details: { mutation: native.mutation },
				};
			if (!native.mutation.changed) {
				const noopWarning = store.recordNoop(resolved);
				if (noopWarning)
					return {
						isError: false,
						content: noopWarning,
						details: { mutation: native.mutation },
					};
				return {
					isError: false,
					content: "No changes made: the edit produced identical content.",
					details: { mutation: native.mutation },
				};
			}
			store.recordSuccess(resolved);

			// Auto-recovery: check parse after edit
			const parseError = await checkFileParse(resolved);
			if (parseError) {
				return {
					content:
						`Successfully replaced ${edits.length} block(s) in ${path}.` +
						`\n\n⚠ Parse error detected after edit: ${parseError}` +
						(native.diff ? `\n\nDiff:\n${native.diff}` : ""),
					isError: true,
					details: {
						mutation: native.mutation,
						diff: native.diff,
						parseError: true,
					},
				};
			}

			return {
				isError: false,
				content:
					`Successfully replaced ${edits.length} block(s) in ${path}.\n` +
					(native.diff ? `\n\nDiff:\n${native.diff}` : ""),
				details: {
					mutation: native.mutation,
					diff: native.diff,
				},
			};
		});
	},
};
