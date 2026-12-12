import type { Tool } from "../engine/index.ts";
import { ask } from "../features/ask/index.ts";
import { TaskStore } from "../features/tasks/state.ts";
import { createTodoTool } from "../features/tasks/todo.ts";

interface BuiltinToolsOptions {
	taskStore?: TaskStore | undefined;
	todoEnabled?: boolean;
}

/** Everyday interactive tools; delegation is composed by its own feature. */
export function getBuiltInTools(opts: BuiltinToolsOptions = {}): Tool[] {
	const tools: Tool[] = [];
	if (opts.todoEnabled !== false)
		tools.push(createTodoTool(opts.taskStore ?? new TaskStore()));
	tools.push(ask);
	return tools;
}
