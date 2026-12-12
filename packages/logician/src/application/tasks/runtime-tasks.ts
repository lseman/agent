import type {
	RuntimeEvent,
	TodosEvent,
} from "../../engine/contracts/events.ts";
import type { AgentConfig } from "../../engine/index.ts";
import { TaskStore } from "../../features/tasks/state.ts";
import { createTaskLedger } from "../../features/tasks/todo.ts";
import { createTodoHooks } from "./todo-hooks.ts";
import { TodoTracker, type TodoTrackerHost } from "./todo-tracker.ts";

/** Owns native task state, policy synchronization, progress projection, and observer lifetime. */
export class RuntimeTasks {
	readonly store = new TaskStore();
	readonly ledger = createTaskLedger(this.store);
	private readonly tracker: TodoTracker;
	private readonly unsubscribe: () => void;

	constructor(
		host: TodoTrackerHost,
		private readonly emit: (event: RuntimeEvent) => void,
	) {
		this.tracker = new TodoTracker(host);
		this.unsubscribe = this.store.onTodosChanged((phases, completedTasks) => {
			const projected: TodosEvent["phases"] = phases.map(phase => ({
				name: phase.name,
				tasks: phase.tasks.map(task => ({
					content: task.content,
					status: task.status === "blocked" ? "pending" : task.status,
					...(task.blocker !== undefined ? { blocker: task.blocker } : {}),
				})),
			}));
			this.tracker.setPhases(projected, completedTasks);
			this.emit({ type: "todos", phases: projected, completedTasks });
		});
	}

	createHooks(existing: AgentConfig["hooks"]): AgentConfig["hooks"] {
		return createTodoHooks(this.tracker, this.emit, existing);
	}

	clear(): void {
		this.tracker.resetCycle();
		this.store.clear();
	}

	close(): void {
		this.unsubscribe();
	}
}
