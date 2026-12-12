import { expect, test } from "bun:test";
import type { Tool } from "../../contracts/messages.ts";
import { ToolRegistry } from "../../tools/registry.ts";
import { ToolSearchIndex } from "../../tools/search-index.ts";

function tool(name: string, overrides: Partial<Tool> = {}): Tool {
	return {
		name,
		description: "Find records",
		parameters: { type: "object" },
		execute: async () => "unused",
		...overrides,
	};
}

test("finds tools by display label and compact prompt guidance", () => {
	const registry = new ToolRegistry();
	registry.registerMany([
		tool("opaque_42", {
			deferred: true,
			label: "Database Inspector",
			promptSnippet: "inspect relation dependencies",
		}),
		tool("unrelated", { deferred: true }),
	]);
	expect(
		registry
			.resolveDeferredTools("database inspector", 1)
			.map(tool => tool.name),
	).toEqual(["opaque_42"]);
	expect(
		registry
			.resolveDeferredTools("relation dependencies", 1)
			.map(tool => tool.name),
	).toEqual(["opaque_42"]);
	expect(
		registry
			.toToolDefinitions()
			.map(definition => (definition.function as { name: string }).name),
	).toEqual(["opaque_42", "search_tools"]);
});

test("an exact dispatch name outranks another name with the same tokens", () => {
	const index = new ToolSearchIndex();
	index.set(tool("code_read"));
	index.set(tool("read_code"));
	expect(index.search(" read_code ", 1).map(tool => tool.name)).toEqual([
		"read_code",
	]);
	expect(index.search("read_code", 2).map(tool => tool.name)).toEqual([
		"read_code",
		"code_read",
	]);
	expect(index.search("code_read", 2).map(tool => tool.name)).toEqual([
		"code_read",
		"read_code",
	]);
});

test("bounded selection preserves full ranking across ties, relevance, and registration order", () => {
	const index = new ToolSearchIndex();
	// Fixed permutation presents the heap with winners arriving at many positions.
	for (let position = 0; position < 503; position++) {
		const id = (position * 137) % 503;
		index.set(
			tool(`tool_${id}`, {
				description: `${id % 2 ? "search records" : "search issues"} ${id % 7 ? "" : "urgent"}`,
				label: id % 3 ? "Catalog" : "Issue Browser",
			}),
		);
	}
	for (const query of [
		"search",
		"search records urgent",
		"issue browser",
		"missing",
		"tool_38",
		"",
	]) {
		const full = index.search(query).map(tool => tool.name);
		for (const limit of [1, 2, 5, 20, 600])
			expect(index.search(query, limit).map(tool => tool.name)).toEqual(
				full.slice(0, limit),
			);
	}
});

test("replacement and removal retire old label and prompt terms", () => {
	const index = new ToolSearchIndex();
	index.set(
		tool("opaque", { label: "Old label", promptSnippet: "retired capability" }),
	);
	index.set(tool("opaque", { label: "New label" }));
	expect(index.search("old retired")).toEqual([]);
	expect(index.search("new", 5).map(tool => tool.name)).toEqual(["opaque"]);
	index.delete("opaque");
	expect(index.search("new", 5)).toEqual([]);
	index.set(tool("later"));
	index.clear();
	expect(index.search("records", 5)).toEqual([]);
});

test("invalid selection limits produce no tools", () => {
	const index = new ToolSearchIndex();
	index.set(tool("tool"));
	for (const limit of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])
		expect(index.search("tool", limit)).toEqual([]);
});
