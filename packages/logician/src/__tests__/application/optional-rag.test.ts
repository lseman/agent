import { expect, test } from "bun:test";
import type { RegisteredTool } from "../../engine/index.ts";
import documentRetrieval from "../../features/rag/extension.ts";
import { createInternalUrlRouter } from "../../resources/default-router.ts";
import { getBuiltInTools } from "../../tools/builtin-blocks.ts";

test("document retrieval is absent from the coding defaults", () => {
	expect(getBuiltInTools().some(tool => tool.name.startsWith("rag_"))).toBe(
		false,
	);
	expect(createInternalUrlRouter().hasScheme("rag")).toBe(false);
});

test("opting into document retrieval registers tools and preserves input errors", async () => {
	const tools: RegisteredTool[] = [];
	documentRetrieval({
		registerTool: tool => {
			tools.push(tool);
		},
	});
	expect(tools.map(tool => tool.name)).toEqual([
		"rag_ingest",
		"rag_search",
		"rag_list",
		"rag_delete",
	]);
	expect(tools.filter(tool => tool.readOnly).map(tool => tool.name)).toEqual([
		"rag_search",
		"rag_list",
	]);
	const result = await tools[0].execute(
		"test",
		{},
		{
			cwd: "/workspace",
			sessionId: "test",
			toolCall: { id: "test", name: "rag_ingest", arguments: "{}" },
		},
	);
	expect(result.isError).toBe(true);
	expect(result.content).toContain("path is required");
});

test("pre-cancelled retrieval does not initialize the document engine", async () => {
	const tools: RegisteredTool[] = [];
	documentRetrieval({
		registerTool: tool => {
			tools.push(tool);
		},
	});
	const controller = new AbortController();
	controller.abort(new Error("cancelled before retrieval"));
	for (const tool of tools) {
		await expect(
			tool.execute(
				"call",
				{ path: "unused", query: "unused" },
				{
					cwd: "/workspace",
					sessionId: "session",
					signal: controller.signal,
					toolCall: { id: "call", name: tool.name, arguments: "{}" },
				},
			),
		).rejects.toThrow("cancelled before retrieval");
	}
});
