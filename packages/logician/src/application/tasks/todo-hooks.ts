import type { RuntimeEvent } from "../../engine/contracts/events.ts";
import type { AgentConfig } from "../../engine/index.ts";
import type { TodoTracker } from "./todo-tracker.ts";

/** Adds todo policy without replacing previously composed host callbacks. */
export function createTodoHooks(
	tracker: TodoTracker,
	emit: (event: RuntimeEvent) => void,
	existingHooks: AgentConfig["hooks"],
): AgentConfig["hooks"] {
	return {
		...existingHooks,
		beforeAgentStart: async (ctx, signal) => {
			if (signal?.aborted) return undefined;
			tracker.resetCycle();
			const existing = await existingHooks?.beforeAgentStart?.(ctx, signal);
			if (signal?.aborted) return existing;
			const prelude = tracker.createEagerTodoPrelude(ctx.prompt);
			const messages = [...(existing?.messages ?? [])];
			if (prelude) {
				messages.push(prelude);
			}

			if (messages.length === 0) return existing;
			return { ...existing, messages };
		},
		afterToolCall: async (ctx, signal) => {
			if (signal?.aborted) return undefined;
			const existing = await existingHooks?.afterToolCall?.(ctx, signal);
			if (signal?.aborted) return existing;
			const { toolCall } = ctx;
			const result = existing?.content ?? ctx.result;
			const isError = existing?.isError ?? ctx.isError;
			const name = toolCall.name ?? "";
			if (name === "todo" && !isError) {
				tracker.onTodoToolResult();
				try {
					const parsed = JSON.parse(result);
					if (parsed.value && typeof parsed.value === "object") {
						const obj = parsed.value as Record<string, unknown>;
						if (Array.isArray(obj.phases)) {
							const phases = obj.phases as Array<{
								name: string;
								tasks: Array<{
									content: string;
									status: string;
									blocker?: string;
								}>;
							}>;
							// Cast status to the expected union.
							const typedPhases: Array<{
								name: string;
								tasks: Array<{
									content: string;
									status: "pending" | "in_progress" | "completed" | "abandoned";
									blocker?: string;
								}>;
							}> = phases.map(p => ({
								...p,
								tasks: p.tasks.map(t => ({
									...t,
									status: t.status as
										| "pending"
										| "in_progress"
										| "completed"
										| "abandoned",
								})),
							}));
							const completedTasks = obj.completedTasks as
								| Array<{
										phase: string;
										content: string;
								  }>
								| undefined;
							const completed = tracker.setPhases(typedPhases, completedTasks);
							if (completed && completed.length > 0) {
								emit({
									type: "todos",
									phases: typedPhases,
									completedTasks: completed,
								});
							}
						}
					}
				} catch {
					// Non-JSON result; ignore.
				}
			} else if (!isError) {
				tracker.onMutatingToolResult(name);
				tracker.checkMidRun();
			}
			return existing;
		},
		getToolChoice: async (ctx, signal) => {
			if (signal?.aborted) return undefined;
			const existing = await existingHooks?.getToolChoice?.(ctx, signal);
			if (signal?.aborted) return existing;
			return (
				existing ??
				tracker.createEagerTodoRequirement(
					ctx.messages.findLast(message => message.role === "user")?.content ??
						undefined,
				)
			);
		},
		shouldStopAfterTurn: async (ctx, signal) => {
			if (signal?.aborted) return undefined;
			const existing = await existingHooks?.shouldStopAfterTurn?.(ctx, signal);
			if (signal?.aborted) return existing;
			if (existing !== undefined) return existing;
			tracker.checkCompletion();
			// A reminder enters steering; let the harness consume it in this run.
			return undefined;
		},
	};
}
