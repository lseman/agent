import { expect, test } from "bun:test";
import { type Tool, ToolRegistry } from "../../engine/index.ts";
import {
	applyToolVisibility,
	filterCoreTools,
} from "../../tools/visibility.ts";

function tool(name: string, deferred?: boolean): Tool {
	return {
		name,
		label: name,
		description: name,
		parameters: { type: "object", properties: {} },
		execute: async () => "ok",
		...(deferred === undefined ? {} : { deferred }),
	};
}

test("visibility preserves explicit flags and caller-owned definitions", () => {
	const eager = tool("specialized", false);
	const deferred = tool("read", true);
	const ordinary = tool("read");
	const specialized = tool("specialized");
	expect(applyToolVisibility(eager)).toBe(eager);
	expect(applyToolVisibility(deferred)).toBe(deferred);
	expect(applyToolVisibility(ordinary)).toBe(ordinary);
	const projected = applyToolVisibility(specialized);
	expect(projected.deferred).toBe(true);
	expect(specialized.deferred).toBeUndefined();
	expect(applyToolVisibility(projected)).toBe(projected);
	expect(filterCoreTools([ordinary, specialized])).toEqual([ordinary]);
});

test("discovered tools remain callable and promoted across catalog refreshes", () => {
	const source = tool("specialized");
	const admitted = applyToolVisibility(source);
	const registry = new ToolRegistry();
	registry.registerMany([tool("read"), admitted]);
	const advertised = () =>
		registry
			.toToolDefinitions()
			.map(definition => (definition.function as { name: string }).name);
	expect(advertised()).not.toContain("specialized");
	expect(registry.has("specialized")).toBe(true);
	expect(
		registry.resolveDeferredTools("specialized").map(tool => tool.name),
	).toContain("specialized");
	registry.registerMany([tool("read"), applyToolVisibility(admitted)]);
	expect(advertised()).toContain("specialized");
	expect(source.deferred).toBeUndefined();
});

test("specialized schemas load on demand while local metadata stays searchable", () => {
	const registry = new ToolRegistry();
	const names = [
		"web_search",
		"web_fetch",
		"git",
		"spawn_agent",
		"spawn_agents",
		"manage_task",
	];
	const tools = names.map(name =>
		applyToolVisibility({ ...tool(name), promptSnippet: "special capability" }),
	);
	registry.registerMany(tools);
	const visible = () => registry.toToolDefinitions().map(def => def.function);
	expect(visible()).toMatchObject([{ name: "search_tools" }]);
	for (const item of tools) {
		expect(registry.resolveDeferredTools(item.name, 1)[0]?.name).toBe(
			item.name,
		);
		expect(visible()).toContainEqual({
			name: item.name,
			description: item.description,
			parameters: item.parameters,
		});
		expect(registry.get(item.name)?.promptSnippet).toBe("special capability");
	}
});
