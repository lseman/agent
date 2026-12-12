import { test } from "bun:test";
import assert from "node:assert/strict";
import { ToolRouter } from "../../application/support/tool-router.ts";
import type { Tool } from "../../engine/index.ts";

function makeRouter(tools?: Tool[]) {
	return new ToolRouter({
		cwd: "/tmp/test",
		sessionId: "test-session",
		projectTrusted: true,
		tools,
		emit: () => {},
		onToolAdded: () => {},
		onContextChanged: () => {},
		autoStartMcp: false,
	});
}

test("coding defaults do not register memory tools", () => {
	const router = makeRouter();
	const names = router.getDefaultTools().map(tool => tool.name);
	for (const name of ["retain", "recall", "memory_get"])
		assert.ok(!names.includes(name));
});

test("an explicit memory tool remains owned by its caller", () => {
	const tool: Tool = {
		name: "retain",
		description: "Extension-owned memory",
		parameters: { type: "object" },
		execute: async () => "stored",
	};
	const router = makeRouter([tool]);
	const tools = router.getDefaultTools();
	assert.equal(tools.length, 1);
	assert.equal(tools[0].execute, tool.execute);
});
