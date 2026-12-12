// ── Shared todo state ─────────────────────────────────────────────────────────
// The todo tool owns mutations; core observes the list to decide whether an
// optional continuation nudge is useful.
//
// Adapted from oh-my-pi's TodoPhase/TodoItem model with:
//   - details/notes fields on tasks for richer metadata
//   - completion transitions tracking (phase + content per update)
// Runtime task lists are ephemeral; callers own any persistence policy.

import { notifyObserver } from "../../engine/lifecycle/observers.ts";

/** Status values for phased todo tasks. */
export type TaskStatus =
	| "pending"
	| "in_progress"
	| "completed"
	| "abandoned"
	| "blocked";

/** A single task in the phased todo list. */
export interface Task {
	content: string;
	status: TaskStatus;
	/** When `status === "blocked"`, a note on what the task is waiting for. */
	blocker?: string;
	/** Extra context about the task (e.g. implementation notes, references). */
	details?: string;
	/** Supplementary notes appended over time. */
	notes?: string[];
}

/** A named phase grouping tasks together. */
export interface TaskPhase {
	name: string;
	tasks: Task[];
}

/** A task that became complete in the latest update. */
export interface TodoCompletionTransition {
	phase: string;
	content: string;
}

function clonePhases(source: readonly TaskPhase[]): TaskPhase[] {
	return source.map(phase => ({
		name: phase.name,
		tasks: phase.tasks.map(task => ({
			...task,
			...(task.notes ? { notes: [...task.notes] } : {}),
		})),
	}));
}

export interface TaskMutationContext {
	phases: TaskPhase[];
	allocateId: () => number;
	resetIds: () => void;
}

export interface TaskMutationResult<T> {
	value: T;
	changed: boolean;
}

/** Owns one task list, atomic mutations, completion transitions, and observers. */
export class TaskStore {
	private phases: TaskPhase[] = [];
	private nextId = 1;
	private transitions: TodoCompletionTransition[] = [];
	private readonly listeners = new Set<
		(phases: TaskPhase[], transitions: TodoCompletionTransition[]) => void
	>();

	getTasks(): TaskPhase[] {
		return clonePhases(this.phases);
	}
	getCompletedTransitions(): TodoCompletionTransition[] {
		return this.transitions.map(item => ({ ...item }));
	}
	onTodosChanged(
		listener: (
			phases: TaskPhase[],
			transitions: TodoCompletionTransition[],
		) => void,
	): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	clear(): void {
		this.mutateTasks(ctx => {
			ctx.phases.length = 0;
			ctx.resetIds();
			return { value: undefined, changed: true };
		});
	}
	mutateTasks<T>(
		mutation: (context: TaskMutationContext) => TaskMutationResult<T>,
	): T {
		const draft = clonePhases(this.phases);
		let draftNextId = this.nextId;
		const ctx: TaskMutationContext = {
			phases: draft,
			allocateId: () => draftNextId++,
			resetIds: () => {
				draftNextId = 1;
			},
		};
		const result = mutation(ctx);
		if (!result.changed) return result.value;
		const previous = new Set(
			this.phases.flatMap(phase =>
				phase.tasks
					.filter(task => task.status === "completed")
					.map(task => JSON.stringify([phase.name, task.content])),
			),
		);
		const transitions = ctx.phases.flatMap(phase =>
			phase.tasks
				.filter(
					task =>
						task.status === "completed" &&
						!previous.has(JSON.stringify([phase.name, task.content])),
				)
				.map(task => ({ phase: phase.name, content: task.content })),
		);
		this.phases = clonePhases(ctx.phases);
		this.nextId = draftNextId;
		this.transitions = transitions;
		const snapshot = this.getTasks();
		for (const listener of this.listeners) {
			notifyObserver(
				() =>
					listener(
						clonePhases(snapshot),
						transitions.map(item => ({ ...item })),
					),
				undefined,
				error => console.error("[todo] change listener failed:", error),
			);
		}
		return result.value;
	}
}

/** Compatibility store for standalone callers; runtimes inject their own store. */
export const defaultTaskStore = new TaskStore();
export const getTasks = (): TaskPhase[] => defaultTaskStore.getTasks();
export const getCompletedTransitions =
	(): readonly TodoCompletionTransition[] =>
		defaultTaskStore.getCompletedTransitions();
export const onTodosChanged = (
	listener: (phases: TaskPhase[]) => void,
): (() => void) => defaultTaskStore.onTodosChanged(listener);
export const mutateTasks = <T>(
	mutation: (context: TaskMutationContext) => TaskMutationResult<T>,
): T => defaultTaskStore.mutateTasks(mutation);
