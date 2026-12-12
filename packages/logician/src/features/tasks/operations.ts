import type { Task, TaskPhase } from "./state.ts";

export type TodoOp =
	| "init"
	| "start"
	| "done"
	| "rm"
	| "drop"
	| "block"
	| "unblock"
	| "append"
	| "view"
	| "update";

/** Minimum overlap (after normalization) required for a substring match. */
const TODO_DESCRIPTION_MIN_OVERLAP = 6;

const ANSI_CSI_SEQUENCE = new RegExp(
	`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`,
	"g",
);

function stripNewlines(s: string): string {
	return s
		.replace(ANSI_CSI_SEQUENCE, "")
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function normalizeForTodoMatch(value: string): string {
	return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Report whether `content` likely names the same work as any entry in
 * `descriptions`. Uses normalized substring matching to avoid false
 * collisions on common words.
 */
export function todoMatchesAnyDescription(
	content: string,
	descriptions: readonly string[],
): boolean {
	const normalized = normalizeForTodoMatch(content);
	if (normalized.length < TODO_DESCRIPTION_MIN_OVERLAP) return false;
	for (const desc of descriptions) {
		if (normalizeForTodoMatch(desc).includes(normalized)) return true;
	}
	return false;
}

function findPhase(phases: TaskPhase[], name: string): TaskPhase | undefined {
	return phases.find(p => p.name === name);
}

// ── Operations ────────────────────────────────────────────────────────────────

function opInit(entry: Record<string, unknown>, errors: string[]): TaskPhase[] {
	const items = entry.items as
		| Array<string | { phase: string; items: string[] }>
		| undefined;
	if (!items || !Array.isArray(items)) {
		errors.push("init requires 'items' array.");
		return [];
	}

	const newPhases: TaskPhase[] = [];
	const phaseNames = new Set<string>();

	for (const item of items) {
		if (typeof item === "string") {
			const name = stripNewlines(item);
			if (!name) continue;
			if (phaseNames.has(name)) {
				errors.push(`Duplicate phase '${name}'.`);
				continue;
			}
			phaseNames.add(name);
			newPhases.push({ name, tasks: [] });
		} else if (typeof item === "object" && item && "phase" in item) {
			const name = stripNewlines(String(item.phase));
			if (!name) continue;
			if (phaseNames.has(name)) {
				errors.push(`Duplicate phase '${name}'.`);
				continue;
			}
			phaseNames.add(name);
			const taskNames = Array.isArray(item.items) ? item.items : [];
			const tasks: Task[] = [];
			for (const t of taskNames) {
				const content = stripNewlines(String(t));
				if (!content) continue;
				tasks.push({ content, status: "pending" });
			}
			newPhases.push({ name, tasks });
		}
	}

	if (errors.length > 0) return [];
	return newPhases;
}

// ── Batch apply logic ─────────────────────────────────────────────────────────

function resolveTaskOrError(
	phases: TaskPhase[],
	content: string,
	errors: string[],
	phaseName?: string,
): { task: Task; phase: TaskPhase } | undefined {
	const candidates = phaseName
		? phases.filter(phase => phase.name === phaseName)
		: phases;
	if (phaseName && candidates.length === 0) {
		errors.push(`phase '${phaseName}' not found.`);
		return undefined;
	}
	const matches = candidates.flatMap(phase =>
		phase.tasks
			.filter(task => task.content === content)
			.map(task => ({ phase, task })),
	);
	if (matches.length > 1) {
		errors.push(`task '${content}' is ambiguous; specify a unique phase.`);
		return undefined;
	}
	const result = matches[0];
	if (!result) errors.push(`task '${content}' not found.`);
	return result;
}

function resolvePhaseOrError(
	phases: TaskPhase[],
	name: string,
	errors: string[],
): TaskPhase | undefined {
	const phase = findPhase(phases, name);
	if (!phase) errors.push(`phase '${name}' not found.`);
	return phase;
}

function applyParams(
	phases: TaskPhase[],
	entry: Record<string, unknown>,
	errors: string[],
): TaskPhase[] {
	const op = entry.op as TodoOp;
	const phaseName = stripNewlines(String(entry.phase || ""));
	const taskContent = stripNewlines(String(entry.task || ""));
	const blocker = stripNewlines(String(entry.blocker || ""));

	switch (op) {
		case "start": {
			if (!phaseName || !taskContent) {
				errors.push("both 'phase' and 'task' are required.");
				return phases;
			}
			const result = resolveTaskOrError(phases, taskContent, errors, phaseName);
			if (!result) return phases;
			if (result.task.status === "in_progress") {
				errors.push("Task already in progress.");
				return phases;
			}
			if (result.task.status === "completed") {
				errors.push("Task already completed.");
				return phases;
			}
			result.task.status = "in_progress";
			return phases;
		}

		case "view":
			return phases;

		case "update": {
			if (!taskContent) errors.push("'task' is required.");
			else resolveTaskOrError(phases, taskContent, errors, phaseName);
			return phases;
		}

		case "done": {
			if (!taskContent) {
				errors.push("'task' is required.");
				return phases;
			}
			const result = resolveTaskOrError(phases, taskContent, errors, phaseName);
			if (!result) return phases;
			result.task.status = "completed";
			return phases;
		}

		case "rm": {
			if (!phaseName || !taskContent) {
				errors.push("both 'phase' and 'task' are required.");
				return phases;
			}
			const target = resolvePhaseOrError(phases, phaseName, errors);
			if (!target) return phases;
			const idx = target.tasks.findIndex(t => t.content === taskContent);
			if (idx === -1) {
				errors.push(`task '${taskContent}' not in phase '${phaseName}'.`);
				return phases;
			}
			target.tasks.splice(idx, 1);
			return phases;
		}

		case "drop": {
			if (!phaseName) {
				errors.push("'phase' is required.");
				return phases;
			}
			const idx = phases.findIndex(p => p.name === phaseName);
			if (idx === -1) {
				errors.push(`phase '${phaseName}' not found.`);
				return phases;
			}
			phases.splice(idx, 1);
			return phases;
		}

		case "block": {
			if (!phaseName || !taskContent || !blocker) {
				errors.push("'blocker' is required.");
				return phases;
			}
			const result = resolveTaskOrError(phases, taskContent, errors, phaseName);
			if (!result) return phases;
			result.task.blocker = blocker;
			result.task.status = "pending";
			return phases;
		}

		case "unblock": {
			if (!taskContent) {
				errors.push("'task' is required.");
				return phases;
			}
			const result = resolveTaskOrError(phases, taskContent, errors, phaseName);
			if (!result) return phases;
			result.task.blocker = undefined;
			return phases;
		}

		case "append": {
			if (!phaseName || !entry.tasks || !Array.isArray(entry.tasks)) {
				errors.push("'phase' and 'tasks' are required.");
				return phases;
			}
			const taskList = entry.tasks as string[];
			const existingPhase = findPhase(phases, phaseName);
			if (!existingPhase) {
				const newTasks: Task[] = [];
				for (const content of taskList) {
					const cleaned = stripNewlines(String(content));
					if (cleaned) newTasks.push({ content: cleaned, status: "pending" });
				}
				phases.push({ name: phaseName, tasks: newTasks });
				return phases;
			}
			for (const content of taskList) {
				const cleaned = stripNewlines(String(content));
				if (!cleaned) continue;
				if (!existingPhase.tasks.find(ex => ex.content === cleaned)) {
					existingPhase.tasks.push({ content: cleaned, status: "pending" });
				}
			}
			return phases;
		}

		case "init": {
			const newPhases = opInit(entry, errors);
			if (errors.length > 0) return phases;
			return newPhases;
		}

		default:
			errors.push(`unknown op '${op}'.`);
			return phases;
	}
}

function resolveTodoParams(
	entry: Record<string, unknown>,
	phases: TaskPhase[],
	errors: string[],
): TaskPhase[] {
	const op = entry.op as TodoOp;
	if (!op) return phases;

	if (!phases.length) {
		if (entry.items && Array.isArray(entry.items)) {
			return applyParams(phases, { ...entry, op: "init" }, errors);
		}
		if (entry.tasks && Array.isArray(entry.tasks) && entry.phase) {
			return applyParams(phases, { ...entry, op: "append" }, errors);
		}
	}

	return applyParams(phases, entry, errors);
}

/** Apply one normalized operation to a caller-owned draft; errors prevent commit. */
export function applyTodoOperation(
	phases: TaskPhase[],
	entry: Record<string, unknown>,
): { phases: TaskPhase[]; errors: string[] } {
	const errors: string[] = [];
	const op = entry.op || entry.action;
	const metadata: { details?: string; note?: string } = {};
	for (const key of ["details", "note"] as const) {
		if (entry[key] === undefined) continue;
		if (typeof entry[key] !== "string" || entry[key].length > 4000) {
			errors.push(`'${key}' must be a string of at most 4000 characters.`);
			continue;
		}
		metadata[key] = stripNewlines(entry[key]);
		if (key === "note" && !metadata[key])
			errors.push("'note' must not be empty.");
	}
	const hasMetadata = entry.details !== undefined || entry.note !== undefined;
	if (op === "update" && !hasMetadata)
		errors.push("'update' requires 'details' or 'note'.");
	if (
		hasMetadata &&
		!["start", "done", "block", "unblock", "update"].includes(String(op))
	)
		errors.push(
			"'details' and 'note' require a task operation: start, done, block, unblock, or update.",
		);
	if (errors.length) return { phases, errors };
	const updated = resolveTodoParams({ ...entry, op }, phases, errors);
	if (!errors.length && hasMetadata) {
		const target = resolveTaskOrError(
			updated,
			stripNewlines(String(entry.task || "")),
			errors,
			stripNewlines(String(entry.phase || "")),
		);
		if (target) {
			if (
				metadata.note !== undefined &&
				(target.task.notes?.length ?? 0) >= 100
			)
				errors.push("A task supports at most 100 notes.");
			if (!errors.length) {
				if (metadata.details !== undefined) {
					if (metadata.details) target.task.details = metadata.details;
					else target.task.details = undefined;
				}
				if (metadata.note !== undefined) {
					target.task.notes ??= [];
					target.task.notes.push(metadata.note);
				}
			}
		}
	}
	return { phases: updated, errors };
}
