import { expect, test } from "bun:test";
import { AgentRuntime } from "../../../application/agent-runtime.ts";
import type { Tool } from "../../../engine/index.ts";
import { todo_tool } from "../../../features/tasks/todo.ts";

async function view(tool: Tool): Promise<string> {
	const result = await tool.execute({ op: "view" }, {});
	return typeof result === "string" ? result : result.content;
}

test("runtimes isolate todo tools, events, conversation changes, and stopped subscriptions", async () => {
	const options = {
		baseUrl: "http://127.0.0.1:1",
		model: "test",
		runtimeHooksEnabled: false,
	};
	const first = new AgentRuntime(options);
	const second = new AgentRuntime(options);
	try {
		const a = first.getTools().get("todo");
		const b = second.getTools().get("todo");
		if (!a || !b) throw new Error("Missing todo tool");
		const init = {
			op: "init",
			items: [{ phase: "Work", items: ["Own task"] }],
		};
		const secondSequence = second.events.snapshot().at(-1)?.sequence ?? 0;
		await a.execute(init, {});
		expect(await view(b)).toBe("No tasks.");
		expect(second.events.snapshot().at(-1)?.sequence ?? 0).toBe(secondSequence);
		await a.execute({ op: "done", task: "Own task" }, {});
		const completed = first.events.snapshot().at(-1)?.event;
		expect(
			completed?.type === "todos" ? completed.completedTasks : undefined,
		).toEqual([{ phase: "Work", content: "Own task" }]);
		first.useConversationSession("A");
		expect(await view(a)).toBe("No tasks.");
		await a.execute(init, {});
		first.useConversationSession("A");
		expect(await view(a)).toContain("Own task");
		first.useConversationSession("B");
		expect(await view(a)).toBe("No tasks.");
		await b.execute(init, {});
		await first.reset();
		expect(await view(b)).toContain("Own task");
		await first.stop();
		const stoppedSequence = first.events.snapshot().at(-1)?.sequence ?? 0;
		await a.execute(init, {});
		expect(first.events.snapshot().at(-1)?.sequence ?? 0).toBe(stoppedSequence);
		const activeSequence = second.events.snapshot().at(-1)?.sequence ?? 0;
		await todo_tool.execute({ op: "init", items: [] }, {});
		expect(second.events.snapshot().at(-1)?.sequence ?? 0).toBe(activeSequence);
	} finally {
		await Promise.all([first.stop(), second.stop()]);
	}
});
