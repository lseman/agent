/** Offline default-catalog payload and identity check; no provider or MCP calls. */

import { ToolRouter } from "../application/support/tool-router.ts";
import { ToolRegistry } from "../engine/index.ts";

const router = new ToolRouter({
	cwd: process.cwd(),
	sessionId: "default-tools-benchmark",
	projectTrusted: false,
	autoStartMcp: false,
	emit: () => {},
	onToolAdded: () => {},
	onContextChanged: () => {},
});
try {
	const tools = router.getDefaultTools();
	const registry = new ToolRegistry({ cache: null });
	registry.registerMany(tools);
	const initial = registry.toToolDefinitions();
	const eager = new ToolRegistry({ cache: null });
	eager.registerMany(tools.map(tool => ({ ...tool, deferred: false })));
	for (let index = 0; index < 30; index++) router.getDefaultTools();
	const durations = [];
	for (let index = 0; index < 300; index++) {
		const start = performance.now();
		const snapshot = router.getDefaultTools();
		durations.push(performance.now() - start);
		if (snapshot.some((tool, index) => tool !== tools[index]))
			throw new Error(
				"Default tool identities changed without a catalog change",
			);
	}
	durations.sort((a, b) => a - b);
	const discoveries = [
		{ query: "AST Grep", expected: "ast_grep" },
		{ query: "AST Edit", expected: "ast_edit" },
		{ query: "sandbox", expected: "sandbox" },
		{ query: "file diff", expected: "file_diff" },
	].map(({ query, expected }) => {
		const matches = registry.resolveDeferredTools(query, 1);
		if (matches[0]?.name !== expected)
			throw new Error(`Discovery failed: ${query}`);
		return { query, first: matches[0].name };
	});
	const bytes = (value: unknown) =>
		Buffer.byteLength(JSON.stringify(value), "utf8");
	console.log(
		JSON.stringify(
			{
				runtime: process.versions.bun,
				scope: "offline-default-catalog",
				warmup: 30,
				repetitions: 300,
				available: tools.map(tool => tool.name),
				initial: initial.map(
					definition => (definition.function as { name: string }).name,
				),
				schemaBytes: {
					eager: bytes(eager.toToolDefinitions()),
					initial: bytes(initial),
					afterDiscovery: bytes(registry.toToolDefinitions()),
				},
				snapshotMs: { p50: durations[149], p95: durations[284] },
				discoveries,
			},
			null,
			2,
		),
	);
} finally {
	await router.close();
}
