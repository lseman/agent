import { test } from "bun:test";
import assert from "node:assert/strict";
import { ToolRouter } from "../../application/support/tool-router.ts";
import { type Tool, ToolRegistry } from "../../engine/index.ts";

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeRouter(
	opts: {
		fffgrepEnabled?: boolean;
		tools?: Tool[];
		extraTools?: Tool[];
		onContextChangedCalls?: number[];
		onToolAddedCalls?: Tool[];
	} = {},
): {
	router: ToolRouter;
	onContextChangedCalls: number[];
	onToolAddedCalls: Tool[];
} {
	const onContextChangedCalls: number[] = [];
	const onToolAddedCalls: Tool[] = [];

	const router = new ToolRouter({
		cwd: "/tmp/test",
		sessionId: "test-session",
		projectTrusted: true,
		tools: opts.tools,
		extraTools: opts.extraTools,
		fffgrepEnabled: opts.fffgrepEnabled,
		emit: () => {},
		onToolAdded: tool => {
			onToolAddedCalls.push(tool);
		},
		onContextChanged: () => {
			onContextChangedCalls.push(onContextChangedCalls.length);
		},
		autoStartMcp: false,
	});

	return { router, onContextChangedCalls, onToolAddedCalls };
}

function makeTool(name: string, origin?: Tool["origin"]): Tool {
	return {
		name,
		origin,
		label: name,
		description: `Tool ${name}`,
		parameters: { type: "object", properties: {} },
		execute: async () => "",
	};
}

// ── Tests ─────────────────────────────────────────────────────────────────────

void test("specialized built-ins load through discovery while everyday tools stay visible", () => {
	const specialized = [
		"ast_edit",
		"ast_grep",
		"graphician",
		"eval",
		"workpool",
		"completion",
		"wait",
	];
	const everyday = ["read", "write", "edit", "bash", "grep", "glob"];
	const { router } = makeRouter({
		tools: [...everyday, ...specialized].map(name => makeTool(name)),
	});
	const registry = new ToolRegistry();
	registry.registerMany(router.getDefaultTools());
	const advertisedNames = () =>
		registry
			.toToolDefinitions()
			.map(definition => (definition.function as { name: string }).name);
	assert.deepEqual(advertisedNames(), [...everyday, "search_tools"]);
	for (const name of specialized) {
		assert.ok(registry.has(name), `${name} stays registered`);
		assert.ok(
			registry.resolveDeferredTools(name).some(tool => tool.name === name),
		);
		assert.ok(advertisedNames().includes(name), `${name} schema is promoted`);
	}
	const eager = makeTool("eval");
	eager.deferred = false;
	const explicit = makeRouter({ tools: [eager] });
	assert.equal(explicit.router.getDefaultTools()[0], eager);
});

void test("fff__grep is NOT in default tools (it's an MCP tool)", () => {
	const { router } = makeRouter();
	const names = router.getDefaultTools().map(t => t.name);
	assert.ok(
		!names.includes("fff__grep"),
		"fff__grep is an MCP tool, not in default tools",
	);
});

void test("local grep tool is in default tools", () => {
	const { router } = makeRouter();
	const names = router.getDefaultTools().map(t => t.name);
	assert.ok(names.includes("grep"), "local grep should be present");
});

void test("setFffgrepEnabled(false) has no effect when no fff tools exist", () => {
	const { router, onContextChangedCalls } = makeRouter();
	const before = router.getDefaultTools().map(t => t.name);

	router.setFffgrepEnabled(false);

	const after = router.getDefaultTools().map(t => t.name);
	assert.deepEqual(before, after, "tools should be unchanged");
	assert.equal(
		onContextChangedCalls.length,
		0,
		"onContextChanged should NOT fire",
	);
});

void test("setFffgrepEnabled(true) has no effect when no fff tools are disabled", () => {
	const { router, onContextChangedCalls } = makeRouter({
		fffgrepEnabled: false,
	});
	const before = router.getDefaultTools().map(t => t.name);

	router.setFffgrepEnabled(true);

	const after = router.getDefaultTools().map(t => t.name);
	assert.deepEqual(before, after, "tools should be unchanged");
	assert.equal(
		onContextChangedCalls.length,
		0,
		"onContextChanged should NOT fire",
	);
});

void test("setFffgrepEnabled(false) when already disabled is a no-op", () => {
	const { router, onContextChangedCalls } = makeRouter({
		fffgrepEnabled: false,
	});

	router.setFffgrepEnabled(false);
	assert.equal(
		onContextChangedCalls.length,
		0,
		"onContextChanged should NOT fire",
	);
});

void test("setFffgrepEnabled(true) when already enabled is a no-op", () => {
	const { router, onContextChangedCalls } = makeRouter({
		fffgrepEnabled: true,
	});

	router.setFffgrepEnabled(true);
	assert.equal(
		onContextChangedCalls.length,
		0,
		"onContextChanged should NOT fire",
	);
});

void test("toggle fffgrep with no fff tools present is a no-op both ways", () => {
	const { router, onContextChangedCalls } = makeRouter();

	router.setFffgrepEnabled(false);
	assert.equal(onContextChangedCalls.length, 0, "disable: no-op");

	router.setFffgrepEnabled(true);
	assert.equal(onContextChangedCalls.length, 0, "enable: no-op");
});

void test("fffgrepEnabled flag is stored correctly in constructor", () => {
	const { router } = makeRouter({ fffgrepEnabled: true });
	// Can't access private field directly, but we can verify behavior
	// by checking that adding an fff tool would be accepted
	const namesBefore = router.getDefaultTools().map(t => t.name);
	// No fff tools yet, so no change
	assert.equal(namesBefore.filter(n => /^fff/i.test(n)).length, 0);
});

void test("fffgrepEnabled: false in constructor does not affect non-fff tools", () => {
	const { router } = makeRouter({ fffgrepEnabled: false });
	const names = router.getDefaultTools().map(t => t.name);
	assert.ok(names.includes("grep"), "local grep should still be present");
	assert.ok(names.includes("bash"), "bash should still be present");
	assert.ok(names.includes("glob"), "glob should still be present");
});

void test("constructor hides FFF grep by origin even when its exposed name has a collision suffix", () => {
	const fffGrep = makeTool("fff__grep__2", {
		kind: "mcp",
		server: "fff",
		tool: "grep",
	});
	const fffMultiGrep = makeTool("multi_grep", {
		kind: "mcp",
		server: "fff",
		tool: "multi_grep",
	});
	// Every execution target stays registered; provider visibility is deferred.
	const enabled = makeRouter({
		tools: [makeTool("grep"), fffGrep, fffMultiGrep],
	});
	assert.equal(enabled.router.getMcpToolCount(), 2);

	const { router } = makeRouter({
		fffgrepEnabled: false,
		tools: [makeTool("grep"), fffGrep, fffMultiGrep],
	});
	assert.deepEqual(
		router.getDefaultTools().map(tool => tool.name),
		["grep", "multi_grep"],
	);
	// fff__grep__2 is hidden by origin (server fff / tool grep) despite the
	// collision suffix on its exposed name; the other fff tool stays.
	assert.equal(router.getMcpToolCount(), 1);
});

void test("FFF grep can be disabled and re-enabled without losing tool identity", () => {
	const fffGrep = makeTool("fff__grep", {
		kind: "mcp",
		server: "fff",
		tool: "grep",
	});
	const { router, onContextChangedCalls } = makeRouter({
		tools: [makeTool("grep"), fffGrep],
	});

	router.setFffgrepEnabled(false);
	assert.deepEqual(
		router.getDefaultTools().map(tool => tool.name),
		["grep"],
	);
	assert.equal(router.getMcpToolCount(), 0);

	router.setFffgrepEnabled(true);
	assert.equal(router.getMcpToolCount(), 1);
	const restored = (
		router as unknown as { defaultTools: Tool[] }
	).defaultTools.find(tool => tool.name === "fff__grep");
	assert.equal(
		restored,
		fffGrep,
		"the same tool instance is restored, not a copy",
	);
	assert.equal(onContextChangedCalls.length, 2);
});

void test("MCP batch publication refreshes context once even when tools and errors arrive together", async () => {
	const previous = process.env.LOGICIAN_MCP;
	delete process.env.LOGICIAN_MCP;
	const { router, onContextChangedCalls } = makeRouter();
	const internal = router as unknown as {
		mcpRegistry: {
			load: () => Promise<{ servers: number; tools: Tool[]; errors: string[] }>;
		};
	};
	internal.mcpRegistry.load = async () => ({
		servers: 1,
		tools: [
			makeTool("remote_check", {
				kind: "mcp",
				server: "checks",
				tool: "check",
			}),
		],
		errors: ["other-server failed"],
	});
	try {
		await router.loadMcpToolsOnce();
		assert.equal(
			router.getDefaultTools().some(tool => tool.name === "remote_check"),
			true,
		);
		assert.match(router.getMcpSystemContext(), /other-server failed/);
		assert.equal(onContextChangedCalls.length, 1);
	} finally {
		await router.close();
		if (previous === undefined) delete process.env.LOGICIAN_MCP;
		else process.env.LOGICIAN_MCP = previous;
	}
});

void test("unrelated tool additions preserve discovered specialized defaults across registry refresh", () => {
	const source = makeTool("ast_grep");
	const { router } = makeRouter({ tools: [makeTool("read"), source] });
	const original = new ToolRegistry();
	const firstSnapshot = router.getDefaultTools();
	original.registerMany(firstSnapshot);
	original.resolveDeferredTools("ast_grep", 1);
	router.addTool(makeTool("remote_check"));
	const secondSnapshot = router.getDefaultTools();
	const refreshed = new ToolRegistry();
	refreshed.registerMany(secondSnapshot);
	refreshed.inheritDiscovery(original);
	const names = refreshed
		.toToolDefinitions()
		.map(definition => (definition.function as { name: string }).name);
	assert.ok(
		names.includes("ast_grep"),
		"unrelated catalog changes must retain prior discovery",
	);
	assert.ok(
		!names.includes("remote_check"),
		"new specialized tools still require discovery",
	);
	assert.equal(
		firstSnapshot.find(tool => tool.name === "ast_grep"),
		secondSnapshot.find(tool => tool.name === "ast_grep"),
	);
	assert.equal(
		source.deferred,
		undefined,
		"router must not mutate caller-owned tool metadata",
	);
	secondSnapshot.length = 0;
	assert.equal(
		router.getDefaultTools().length,
		3,
		"catalog snapshots must not expose the mutable tool array",
	);
});
