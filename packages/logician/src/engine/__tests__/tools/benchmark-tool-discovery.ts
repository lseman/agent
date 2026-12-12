/** Deterministic retrieval/payload benchmark; no provider calls or credentials. */

import type { Tool } from "../../contracts/messages.ts";
import { ToolRegistry } from "../../tools/registry.ts";

const cases = [
	{
		server: "github",
		name: "search_issues",
		description: "Find GitHub issues and pull requests",
		query: "github issues",
	},
	{
		server: "slack",
		name: "search_messages",
		description: "Find Slack messages in channels",
		query: "slack messages",
	},
	{
		server: "drive",
		name: "list_files",
		description: "List Drive files and folders",
		query: "drive files",
	},
	{
		server: "sentry",
		name: "search_errors",
		description: "Find Sentry errors and stack traces",
		query: "sentry errors",
	},
	{
		server: "postgres",
		name: "query_tables",
		description: "Query Postgres tables with SQL",
		query: "postgres tables",
	},
	{
		server: "browser",
		name: "capture_screenshot",
		description: "Capture browser screenshot",
		query: "browser screenshot",
	},
];
const tools: Tool[] = [];
for (const entry of cases) {
	for (let index = 0; index < 200; index++)
		tools.push({
			name: `${entry.server}_${index ? `other_${index}` : entry.name}`,
			origin: {
				kind: "mcp",
				server: entry.server,
				tool: index ? `other_${index}` : entry.name,
			},
			description: index
				? `Search unrelated ${entry.server} records for operation ${index}`
				: entry.description,
			parameters: {
				type: "object",
				properties: {
					query: { type: "string", description: "Focused query" },
					options: {
						type: "object",
						description: "Optional search filters. ".repeat(40),
					},
				},
				required: ["query"],
			},
			execute: async () => "unused",
		});
}
const registry = new ToolRegistry();
const setup = performance.now();
registry.registerMany(tools);
const indexMs = performance.now() - setup;
const initialBytes = JSON.stringify(registry.toToolDefinitions()).length;
const samples: number[] = [];
let top1 = 0;
const rows = cases.map(entry => {
	const terms = entry.query.split(" ");
	const old = tools.filter(tool =>
		terms.some(term =>
			`${tool.name} ${tool.description}`.toLowerCase().includes(term),
		),
	);
	const start = performance.now();
	const result = registry.resolveDeferredTools(entry.query, 5);
	samples.push(performance.now() - start);
	const expected = `${entry.server}_${entry.name}`;
	if (result[0]?.name === expected) top1++;
	return {
		query: entry.query,
		expected,
		first: result[0]?.name,
		loaded: result.length,
		legacyUnboundedMatches: old.length,
	};
});
for (let index = 0; index < 200; index++) {
	const entry = cases[index % cases.length];
	if (!entry) continue;
	const start = performance.now();
	registry.resolveDeferredTools(entry.query, 5);
	samples.push(performance.now() - start);
}
samples.sort((a, b) => a - b);
const percentile = (fraction: number) =>
	Number(
		(samples[Math.floor((samples.length - 1) * fraction)] ?? 0).toFixed(3),
	);
const allBytes = JSON.stringify(
	tools.map(tool => ({
		type: "function",
		function: {
			name: tool.name,
			description: tool.description,
			parameters: tool.parameters,
		},
	})),
).length;
console.log(
	JSON.stringify(
		{
			fixtureTools: tools.length,
			cases: rows,
			top1: `${top1}/${cases.length}`,
			indexMs: Number(indexMs.toFixed(3)),
			lookupMs: { p50: percentile(0.5), p95: percentile(0.95) },
			schemaBytes: {
				all: allBytes,
				initial: initialBytes,
				afterSixQueries: JSON.stringify(registry.toToolDefinitions()).length,
			},
		},
		null,
		2,
	),
);
if (top1 !== cases.length) throw new Error("Tool retrieval fixture regressed");

// Broad queries exercise selection cost rather than only selective postings.
const scaleResults = [1200, 12000, 24000].map(size => {
	const scaled = new ToolRegistry({ cache: null });
	const start = performance.now();
	for (let index = 0; index < size; index++)
		scaled.register({
			name: `records_${String(index).padStart(5, "0")}`,
			description: "Search unrelated records across connected services",
			deferred: true,
			parameters: { type: "object", properties: {} },
			execute: async () => "unused",
		});
	const indexMs = performance.now() - start;
	for (let index = 0; index < 30; index++)
		scaled.resolveDeferredTools("search records", 5);
	const durations = [];
	for (let index = 0; index < 300; index++) {
		const before = performance.now();
		const matches = scaled.resolveDeferredTools("search records", 5);
		durations.push(performance.now() - before);
		if (matches.length !== 5 || matches[0]?.name !== "records_00000")
			throw new Error("Broad-query ordering regressed");
	}
	durations.sort((a, b) => a - b);
	return {
		tools: size,
		indexMs: Number(indexMs.toFixed(3)),
		lookupMs: {
			p50: Number((durations[149] ?? 0).toFixed(3)),
			p95: Number((durations[284] ?? 0).toFixed(3)),
		},
	};
});
console.log(
	JSON.stringify(
		{
			runtime: process.versions.bun,
			warmup: 30,
			repetitions: 300,
			broadQueries: scaleResults,
		},
		null,
		2,
	),
);
