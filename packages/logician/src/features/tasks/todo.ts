/** Phased todo tool adapter; state, operations, and rendering have separate owners. */
import type { Tool, ToolResult } from "../../engine/index.ts";
import { formatSummary, formatTaskView } from "./format.ts";
import { applyTodoOperation, type TodoOp } from "./operations.ts";
import { defaultTaskStore, type TaskStore } from "./state.ts";

export { markdownToPhases, phasesToMarkdown } from "./format.ts";
export type { TodoOp } from "./operations.ts";
export { todoMatchesAnyDescription } from "./operations.ts";
export type { TaskPhase } from "./state.ts";
export { getTasks, onTodosChanged } from "./state.ts";

/** Read-only task state supplied by an optional capability package. */
interface TaskLedger {
	snapshot(): readonly { id: number; subject: string; status: string }[];
}

function parseTodoArguments(raw: unknown): Record<string, unknown> {
	if (typeof raw === "string") {
		try {
			raw = JSON.parse(raw);
		} catch {
			return {};
		}
	}
	return raw !== null && typeof raw === "object" && !Array.isArray(raw)
		? (raw as Record<string, unknown>)
		: {};
}

export function createTodoTool(store: TaskStore = defaultTaskStore): Tool {
	return {
		readOnly: false,
		executionMode: args =>
			args.op === "view" || (args.op === undefined && args.action === "view")
				? "parallel"
				: "sequential",
		name: "todo",
		label: "Todo",
		hookAliases: ["Todo"],
		description:
			"Manage a phased task list for tracking multi-step progress. " +
			"Operations: init (create phases with tasks), start (mark in_progress), done (mark completed), " +
			"rm (remove task), drop (remove phase), block/unblock (set/clear blocker), append (add tasks to phase), update (task context without changing status), view (list all). " +
			"Init takes { phase: string, items: string[] } entries or just phase name strings. " +
			"Use phases to organize work (e.g., 'Foundation', 'Implementation', 'Verification'). " +
			"Use details and note on start/done/block/unblock/update for selected-task context; each is at most 4000 characters, with up to 100 notes per task.",
		promptSnippet: "Manage phased task list with status tracking",
		promptGuidelines: [
			"Use todo to track multi-step progress; mark in_progress before work, completed immediately when done",
		],
		parameters: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: [
						"init",
						"start",
						"done",
						"rm",
						"drop",
						"block",
						"unblock",
						"append",
						"view",
						"update",
					],
					description: "Operation to apply",
				},
				phase: {
					type: "string",
					description:
						"Phase name (required for start/done/rm/block/unblock/append)",
				},
				task: {
					type: "string",
					description:
						"Task content (required for start/done/rm/block/unblock)",
				},
				blocker: {
					type: "string",
					description: "Blocker description (required for block)",
				},
				details: {
					type: "string",
					description: "Selected task context; empty string clears it",
					maxLength: 4000,
				},
				note: {
					type: "string",
					description:
						"Non-empty note to append to the selected task (up to 100 notes)",
					maxLength: 4000,
				},
				tasks: {
					type: "array",
					items: { type: "string" },
					description: "Task content strings (for append or init items)",
				},
				items: {
					type: "array",
					description: "Init items: phase names or { phase, items } objects",
				},
			},
			required: ["op"],
		},
		prepareArguments: parseTodoArguments,
		execute: async (args): Promise<ToolResult> => {
			const entry = parseTodoArguments(args);
			const op = (entry.op as TodoOp) || (entry.action as TodoOp);

			if (!op)
				return {
					content:
						"Error: 'op' is required. Use: init, start, done, rm, drop, block, unblock, append, update, view.",
					isError: true,
				};

			const previousPhases = store.getTasks();
			const { phases: updated, errors } = applyTodoOperation(
				previousPhases,
				entry,
			);
			const effective = updated;
			if (errors.length > 0)
				return { content: errors.join("\n"), isError: true };
			if (op === "view")
				return { content: formatTaskView(effective), isError: false };

			if (!errors.length) {
				store.mutateTasks(ctx => {
					ctx.phases.length = 0;
					for (const p of effective) {
						ctx.phases.push({
							name: p.name,
							tasks: p.tasks.map(t => ({ ...t })),
						});
					}
					return {
						value: `Updated ${effective.length} phase(s)`,
						changed: true,
					};
				});
			}

			return { content: formatSummary(effective, errors), isError: false };
		},
	};
}

export const todo_tool = createTodoTool();

// ── TaskLedger adapter ────────────────────────────────────────────────────────
// Converts phased tasks to the flat TaskLedgerEntry format expected by the
// autonomous policy and continuation logic.

export function createTaskLedger(
	store: TaskStore = defaultTaskStore,
): TaskLedger {
	return {
		snapshot: () => {
			const phases = store.getTasks();
			const entries: Array<{
				id: number;
				subject: string;
				status: string;
			}> = [];
			let idx = 0;
			for (const phase of phases) {
				for (const task of phase.tasks) {
					entries.push({
						id: idx++,
						subject: `${phase.name}: ${task.content}`,
						status: task.status,
					});
				}
			}
			return entries;
		},
	};
}

export const taskLedger = createTaskLedger();
