import { test } from "bun:test";
import assert from "node:assert/strict";
import { microCompactCompactableMessages } from "../../context/compaction/engine/index.ts";
import type { Tool } from "../../index.ts";
import { ToolRegistry } from "../../tools/registry.ts";

function makeTool(overrides: Partial<Tool> & { name: string }): Tool {
	return {
		description: "test tool",
		parameters: { type: "object", properties: {} },
		execute: async () => "ok",
		...overrides,
	} as Tool;
}

function call(name: string, args: Record<string, unknown> = {}) {
	return { id: "call_1", name, arguments: JSON.stringify(args) };
}

void test("registry does not cache tools without cacheable flag", async () => {
	let executions = 0;
	const registry = new ToolRegistry();
	registry.register(
		makeTool({
			name: "counter",
			execute: async () => `run ${++executions}`,
		}),
	);

	const first = await registry.execute(call("counter"));
	const second = await registry.execute(call("counter"));
	assert.equal(first.content, "run 1");
	assert.equal(second.content, "run 2");
	assert.equal(executions, 2);
});

void test("registry caches tools that opt in via cacheable", async () => {
	let executions = 0;
	const registry = new ToolRegistry();
	registry.register(
		makeTool({
			name: "pure",
			cacheable: true,
			execute: async () => `run ${++executions}`,
		}),
	);

	const first = await registry.execute(call("pure"));
	const second = await registry.execute(call("pure"));
	assert.equal(first.content, "run 1");
	assert.equal(second.content, "run 1");
	assert.equal(executions, 1);
});

void test("registry times out hung tools", async () => {
	const registry = new ToolRegistry();
	registry.register(
		makeTool({
			name: "hang",
			timeoutMs: 50,
			execute: () => new Promise(() => {}),
		}),
	);

	const result = await registry.execute(call("hang"));
	assert.equal(result.isError, true);
	assert.match(result.content, /timed out/);
});

void test("registry aborts a tool when its timeout expires", async () => {
	let aborted = false;
	const registry = new ToolRegistry();
	registry.register(
		makeTool({
			name: "abortable",
			timeoutMs: 20,
			execute: async (_args, ctx) =>
				new Promise<string>(resolve => {
					ctx.signal?.addEventListener(
						"abort",
						() => {
							aborted = true;
							resolve("aborted");
						},
						{ once: true },
					);
				}),
		}),
	);

	const result = await registry.execute(call("abortable"));
	assert.equal(result.isError, true);
	assert.equal(aborted, true);
});

void test("registry disables caching when cache is null", async () => {
	let executions = 0;
	const registry = new ToolRegistry({ cache: null });
	registry.register(
		makeTool({
			name: "uncached",
			cacheable: true,
			execute: async () => `run ${++executions}`,
		}),
	);

	await registry.execute(call("uncached"));
	await registry.execute(call("uncached"));
	assert.equal(executions, 2);
});

void test("registry honors the configured cache size", async () => {
	let executions = 0;
	const registry = new ToolRegistry({ cacheSize: 1 });
	registry.register(
		makeTool({
			name: "bounded",
			cacheable: true,
			execute: async () => `run ${++executions}`,
		}),
	);

	await registry.execute(call("bounded", { key: "a" }));
	await registry.execute(call("bounded", { key: "b" }));
	await registry.execute(call("bounded", { key: "a" }));
	assert.equal(executions, 3);
});

void test("registry caps oversized tool results with middle truncation", async () => {
	const registry = new ToolRegistry({ maxResultChars: 1000 });
	const big = "A".repeat(600) + "MIDDLE".repeat(200) + "Z".repeat(600);
	registry.register(makeTool({ name: "flood", execute: async () => big }));

	const result = await registry.execute(call("flood"));
	assert.ok(result.content.length < big.length);
	assert.match(result.content, /truncated/);
	assert.ok(result.content.startsWith("A"));
	assert.ok(result.content.endsWith("Z"));
});

void test("registry propagates path policy to tool contexts", async () => {
	const registry = new ToolRegistry({
		cwd: "/workspace",
		allowedPaths: ["/shared"],
		allowAllPaths: true,
	});
	registry.register(
		makeTool({
			name: "context",
			execute: async (_args, ctx) =>
				JSON.stringify({
					cwd: ctx.cwd,
					allowedPaths: ctx.allowedPaths,
					allowAllPaths: ctx.allowAllPaths,
				}),
		}),
	);

	const result = await registry.execute(call("context"));
	assert.deepEqual(JSON.parse(result.content), {
		cwd: "/workspace",
		allowedPaths: ["/shared"],
		allowAllPaths: true,
	});
});

void test("micro-compaction spares recent messages and user prompts", () => {
	const oldToolResult = {
		role: "tool",
		content: "T".repeat(10_000),
	};
	const oldUserPrompt = {
		role: "user",
		content: "U".repeat(10_000),
	};
	const messages = [
		oldUserPrompt,
		oldToolResult,
		...Array.from({ length: 6 }, (_, i) => ({
			role: "tool",
			content: `${"R".repeat(10_000)}#${i}`,
		})),
	];

	const result = microCompactCompactableMessages(messages);

	// Old tool result trimmed, both head and tail preserved.
	const trimmedTool = String(result.messages[1]?.content);
	assert.ok(trimmedTool.length < 10_000);
	assert.match(trimmedTool, /compacted/);
	assert.ok(trimmedTool.startsWith("T"));
	assert.ok(trimmedTool.endsWith("T"));

	// Old user prompt under its 14k cap — untouched.
	assert.equal(String(result.messages[0]?.content).length, 10_000);

	// Recent messages untouched even when oversized.
	for (let i = 2; i < result.messages.length; i++) {
		assert.equal(String(result.messages[i]?.content).length, 10_002);
	}
});

void test("provider tool definitions normalize external JSON Schema dialects", () => {
	const registry = new ToolRegistry();
	registry.register({
		name: "external_tool",
		description: "External tool",
		parameters: {
			$schema: "https://json-schema.org/draft/2020-12/schema",
			$defs: { value: { type: ["string", "null"], format: "uri" } },
			type: "object",
			properties: {
				url: {
					$ref: "#/$defs/value",
					pattern:
						"^(?:(?:\\d\\d[2468][048])-02-29|\\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01]))$",
					propertyNames: { pattern: "^[a-z]+$" },
				},
				mode: { const: "safe" },
			},
			unevaluatedProperties: false,
			required: ["url", "missing"],
		},
		execute: async () => ({ content: "ok" }),
	});

	const definition = registry.toToolDefinitions()[0] as {
		function: { parameters: Record<string, unknown> };
	};
	assert.deepEqual(definition.function.parameters, {
		type: "object",
		properties: {
			url: { type: "string" },
			mode: { enum: ["safe"] },
		},
		required: ["url"],
	});
});

void test("MCP-origin tools are withheld from provider definitions until resolved", () => {
	const registry = new ToolRegistry();
	registry.register(makeTool({ name: "read" }));
	registry.register(
		makeTool({
			name: "github_search_issues",
			description: "Search GitHub issues and pull requests",
			origin: { kind: "mcp", server: "github", tool: "search_issues" },
		}),
	);

	const names = registry.toToolDefinitions().map(def => {
		const fn = def.function as { name: string };
		return fn.name;
	});
	assert.ok(names.includes("read"));
	assert.ok(
		names.includes("search_tools"),
		"search_tools should auto-register",
	);
	assert.ok(
		!names.includes("github_search_issues"),
		"deferred MCP tool should be withheld until resolved",
	);
});

void test("search_tools resolves matching deferred tools by keyword", async () => {
	const registry = new ToolRegistry();
	registry.register(
		makeTool({
			name: "github_search_issues",
			description: "Search GitHub issues and pull requests",
			origin: { kind: "mcp", server: "github", tool: "search_issues" },
		}),
	);
	registry.register(
		makeTool({
			name: "playwright_screenshot",
			description: "Take a screenshot of the current page",
			origin: { kind: "mcp", server: "playwright", tool: "screenshot" },
		}),
	);

	const before = registry
		.toToolDefinitions()
		.map(def => (def.function as { name: string }).name);
	assert.ok(!before.includes("github_search_issues"));
	assert.ok(!before.includes("playwright_screenshot"));

	const result = await registry.execute(
		call("search_tools", { query: "github" }),
	);
	assert.match(result.content, /github_search_issues/);
	assert.doesNotMatch(result.content, /playwright_screenshot/);

	const after = registry
		.toToolDefinitions()
		.map(def => (def.function as { name: string }).name);
	assert.ok(
		after.includes("github_search_issues"),
		"resolved tool should now be included",
	);
	assert.ok(
		!after.includes("playwright_screenshot"),
		"non-matching tool should remain withheld",
	);
});

void test("search_tools with no match reports remaining available tools", async () => {
	const registry = new ToolRegistry();
	registry.register(
		makeTool({
			name: "playwright_screenshot",
			description: "Take a screenshot of the current page",
			origin: { kind: "mcp", server: "playwright", tool: "screenshot" },
		}),
	);

	const result = await registry.execute(
		call("search_tools", { query: "nonexistent_capability_xyz" }),
	);
	assert.match(result.content, /No matching tools/);
	assert.match(result.content, /playwright_screenshot/);
});

void test("ranked tool search loads only the best matches and can rediscover a loaded tool", async () => {
	const registry = new ToolRegistry();
	for (let index = 0; index < 100; index++)
		registry.register(
			makeTool({
				name: `noise_${index}`,
				description: "Search unrelated records",
				origin: { kind: "mcp", server: "noise", tool: `tool_${index}` },
			}),
		);
	registry.register(
		makeTool({
			name: "github_search_issues",
			description: "Find GitHub issues",
			origin: { kind: "mcp", server: "github", tool: "search_issues" },
		}),
	);
	const first = await registry.execute(
		call("search_tools", { query: "github issues", limit: 1 }),
	);
	assert.match(first.content, /github_search_issues/);
	const names = registry
		.toToolDefinitions()
		.map(def => (def.function as { name: string }).name);
	assert.deepEqual(
		names.sort(),
		["github_search_issues", "search_tools"].sort(),
	);
	const again = await registry.execute(
		call("search_tools", { query: "github issues", limit: 1 }),
	);
	assert.equal(again.content, first.content);
	registry.unregister("github_search_issues");
	assert.equal(registry.resolveDeferredTools("github issues").length, 0);
});

void test("non-MCP tools can defer schemas while remaining valid execution targets", async () => {
	const registry = new ToolRegistry();
	registry.register({ ...makeTool({ name: "device" }), deferred: true });
	assert.equal(registry.toToolDefinitions().length, 1);
	const result = await registry.execute(call("device", {}));
	assert.notEqual(result.isError, true);
	assert.equal(result.content, "ok");
	assert.equal(registry.resolveDeferredTools("device").length, 1);
	assert.equal(registry.toToolDefinitions().length, 2);
});

void test("discovery refresh preserves unchanged tools but excludes replacements and removals", () => {
	const original = new ToolRegistry();
	const kept = { ...makeTool({ name: "kept" }), deferred: true };
	const replaced = { ...makeTool({ name: "replaced" }), deferred: true };
	const removed = { ...makeTool({ name: "removed" }), deferred: true };
	original.registerMany([kept, replaced, removed]);
	for (const name of ["kept", "replaced", "removed"])
		original.resolveDeferredTools(name);
	const next = new ToolRegistry();
	next.registerMany([kept, { ...replaced }]);
	next.inheritDiscovery(original);
	const names = next
		.toToolDefinitions()
		.map(def => (def.function as { name: string }).name);
	assert.ok(names.includes("kept"));
	assert.ok(!names.includes("replaced"));
	assert.ok(!names.includes("removed"));
});

void test("registry cache evicts the least recently read result", async () => {
	const executions: string[] = [];
	const registry = new ToolRegistry({ cacheSize: 2 });
	registry.register(
		makeTool({
			name: "pure",
			cacheable: true,
			execute: async args => {
				executions.push(String(args.key));
				return String(args.key);
			},
		}),
	);
	for (const key of ["a", "b", "a", "c", "a", "b"])
		await registry.execute(call("pure", { key }));
	assert.deepEqual(executions, ["a", "b", "c", "b"]);
});

void test("cached structured results preserve outcomes and isolate mutable metadata", async () => {
	let executions = 0;
	const registry = new ToolRegistry();
	const metadata = { nested: { values: ["original"] } };
	registry.register(
		makeTool({
			name: "pure",
			cacheable: true,
			execute: async () => {
				executions++;
				return {
					content: "ok",
					isError: false,
					terminate: true,
					details: metadata,
				};
			},
		}),
	);
	const first = await registry.execute(call("pure"));
	metadata.nested.values.push("caller change");
	assert.equal(first.details, metadata);
	const second = await registry.execute(call("pure"));
	assert.deepEqual(second, {
		content: "ok",
		isError: false,
		terminate: true,
		details: { nested: { values: ["original"] } },
	});
	assert.ok(second.details);
	(second.details.nested as { values: string[] }).values.push("reader change");
	const third = await registry.execute(call("pure"));
	assert.deepEqual(third.details, { nested: { values: ["original"] } });
	assert.equal(executions, 1);
});

void test("oversized metadata is returned normally while the registry bypasses cache reuse", async () => {
	const { ToolResultCache } = await import("../../tools/tool-result-cache.ts");
	const cache = new ToolResultCache(10, 60_000, 512);
	const registry = new ToolRegistry({ cache });
	let executions = 0;
	registry.register(
		makeTool({
			name: "large",
			cacheable: true,
			execute: async () => {
				executions++;
				return {
					content: "ok",
					isError: false,
					details: { bytes: new Uint8Array(2048) },
				};
			},
		}),
	);
	for (let index = 0; index < 2; index++) {
		const result = await registry.execute(call("large"));
		assert.equal(result.content, "ok");
		assert.equal(result.isError, false);
		assert.ok(result.details);
		assert.equal((result.details.bytes as Uint8Array).length, 2048);
	}
	assert.equal(executions, 2);
	assert.equal(cache.stats().bytes, 0);
});

void test("pre-cancelled registry calls cannot reuse cached success or consume its entry", async () => {
	let executions = 0;
	const registry = new ToolRegistry();
	registry.register(
		makeTool({
			name: "pure",
			cacheable: true,
			execute: async () => {
				executions++;
				return "cached";
			},
		}),
	);
	await registry.execute(call("pure"));
	const parent = new AbortController();
	parent.abort("cancelled by the user");
	const result = await registry.execute(call("pure"), {
		signal: parent.signal,
	});
	assert.equal(result.isError, true);
	assert.match(result.content, /cancelled by the user/);
	assert.equal(registry.getCacheStats()?.hits, 0);
	assert.equal((await registry.execute(call("pure"))).content, "cached");
	assert.equal(executions, 1);
});

for (const ending of ["success", "cancel"] as const) {
	void test(`registry progress delivery closes after ${ending}, including late callbacks`, async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<string>();
		const parent = new AbortController();
		let update: ((text: string) => void) | undefined;
		const updates: string[] = [];
		let executions = 0;
		const registry = new ToolRegistry();
		registry.register(
			makeTool({
				name: "pure",
				cacheable: true,
				execute: async (_args, ctx) => {
					executions++;
					update = ctx.onUpdate;
					update?.("active");
					entered.resolve();
					return release.promise;
				},
			}),
		);
		const running = registry.execute(call("pure"), {
			signal: parent.signal,
			onUpdate: text => {
				updates.push(text);
			},
		});
		await entered.promise;
		if (ending === "cancel") parent.abort("stop now");
		else release.resolve("done");
		const result = await running;
		assert.equal(result.isError === true, ending === "cancel");
		if (ending === "cancel") assert.match(result.content, /stop now/);
		update?.("late");
		release.resolve("late cache candidate");
		await Bun.sleep(0);
		assert.deepEqual(updates, ["active"]);
		if (ending === "cancel") {
			registry.register(
				makeTool({
					name: "pure",
					cacheable: true,
					execute: async () => {
						executions++;
						return "fresh";
					},
				}),
			);
			assert.equal((await registry.execute(call("pure"))).content, "fresh");
			assert.equal(executions, 2);
		}
	});
}

for (const source of ["owner", "call"] as const) {
	void test(`registry composes distinct signals so ${source} cancellation reaches active work`, async () => {
		const owner = new AbortController();
		const caller = new AbortController();
		const entered = Promise.withResolvers<AbortSignal | undefined>();
		const registry = new ToolRegistry({ signal: owner.signal });
		registry.register(
			makeTool({
				name: "wait",
				execute: async (_args, ctx) => {
					entered.resolve(ctx.signal);
					return new Promise<string>(() => {});
				},
			}),
		);
		const running = registry.execute(call("wait"), { signal: caller.signal });
		const signal = await entered.promise;
		(source === "owner" ? owner : caller).abort(`${source} cancelled`);
		const result = await running;
		assert.equal(signal?.aborted, true);
		assert.equal(result.isError, true);
		assert.match(result.content, new RegExp(`${source} cancelled`));
		assert.equal((source === "owner" ? caller : owner).signal.aborted, false);
	});
}

void test("a live per-call signal cannot hide pre-aborted owner cancellation behind cached success", async () => {
	const owner = new AbortController();
	const registry = new ToolRegistry({ signal: owner.signal });
	let executions = 0;
	registry.register(
		makeTool({
			name: "pure",
			cacheable: true,
			execute: async () => {
				executions++;
				return "cached";
			},
		}),
	);
	await registry.execute(call("pure"));
	owner.abort("runtime stopped");
	const result = await registry.execute(call("pure"), {
		signal: new AbortController().signal,
	});
	assert.equal(result.isError, true);
	assert.match(result.content, /runtime stopped/);
	assert.equal(executions, 1);
	assert.equal(registry.getCacheStats()?.hits, 0);
});

void test("cancelling one registry call leaves its owner and concurrent sibling live", async () => {
	const owner = new AbortController();
	const first = new AbortController();
	const second = new AbortController();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<string>();
	const signals: AbortSignal[] = [];
	const registry = new ToolRegistry({ signal: owner.signal });
	registry.register(
		makeTool({
			name: "wait",
			execute: async (_args, ctx) => {
				assert.ok(ctx.signal);
				signals.push(ctx.signal);
				if (signals.length === 2) entered.resolve();
				return release.promise;
			},
		}),
	);
	const a = registry.execute(call("wait"), { signal: first.signal });
	const b = registry.execute(call("wait"), { signal: second.signal });
	try {
		await entered.promise;
		first.abort("one caller cancelled");
		assert.equal((await a).isError, true);
		assert.equal(owner.signal.aborted, false);
		const sibling = signals[1];
		assert.ok(sibling);
		assert.equal(sibling.aborted, false);
		release.resolve("sibling completed");
		assert.equal((await b).content, "sibling completed");
	} finally {
		release.resolve("cleanup");
		owner.abort();
		await Promise.all([a, b]);
	}
});

void test("invalid tool deadlines return errors without starting extension work", async () => {
	for (const timeoutMs of [-1, Number.NaN, Infinity, 2_147_483_648]) {
		const registry = new ToolRegistry();
		let executions = 0;
		registry.register(
			makeTool({
				name: "invalid",
				timeoutMs,
				execute: async () => {
					executions++;
					return "must not execute";
				},
			}),
		);
		const result = await registry.execute(call("invalid"));
		assert.equal(result.isError, true);
		assert.match(result.content, /timeout.*finite number/);
		assert.equal(executions, 0);
	}
});

void test("replacement retires cached results and requires discovery of the new schema", async () => {
	const registry = new ToolRegistry();
	let executions = 0;
	const original = makeTool({
		name: "device",
		deferred: true,
		cacheable: true,
		execute: async () => `old ${++executions}`,
	});
	registry.register(original);
	registry.resolveDeferredTools("device");
	assert.equal((await registry.execute(call("device"))).content, "old 1");
	registry.register(original);
	assert.equal((await registry.execute(call("device"))).content, "old 1");
	assert.ok(
		registry
			.toToolDefinitions()
			.some(def => (def.function as { name: string }).name === "device"),
	);
	registry.register({ ...original, execute: async () => "new" });
	assert.ok(
		!registry
			.toToolDefinitions()
			.some(def => (def.function as { name: string }).name === "device"),
	);
	assert.equal((await registry.execute(call("device"))).content, "new");
	assert.equal(registry.resolveDeferredTools("device")[0]?.name, "device");
});

void test("retired in-flight calls cannot overwrite the replacement's cached result", async () => {
	const registry = new ToolRegistry();
	let finish!: (value: string) => void;
	let started!: () => void;
	const ready = new Promise<void>(resolve => {
		started = resolve;
	});
	const old = makeTool({
		name: "device",
		cacheable: true,
		execute: async () => {
			started();
			return new Promise<string>(resolve => {
				finish = resolve;
			});
		},
	});
	registry.register(old);
	const pending = registry.execute(call("device"));
	await ready;
	let runs = 0;
	registry.register(
		makeTool({
			name: "device",
			cacheable: true,
			execute: async () => `new ${++runs}`,
		}),
	);
	assert.equal((await registry.execute(call("device"))).content, "new 1");
	finish("old");
	assert.equal((await pending).content, "old");
	assert.equal((await registry.execute(call("device"))).content, "new 1");
	assert.equal(runs, 1);
});

void test("unregistering and reusing the same tool object retires its old operation", async () => {
	const registry = new ToolRegistry();
	let finish!: (value: string) => void;
	let started!: () => void;
	const ready = new Promise<void>(resolve => {
		started = resolve;
	});
	let runs = 0;
	const tool = makeTool({
		name: "device",
		cacheable: true,
		execute: async () => {
			if (++runs > 1) return "fresh";
			started();
			return new Promise<string>(resolve => {
				finish = resolve;
			});
		},
	});
	registry.register(tool);
	const pending = registry.execute(call("device"));
	await ready;
	registry.unregister("device");
	registry.register(tool);
	finish("retired");
	assert.equal((await pending).content, "retired");
	assert.equal((await registry.execute(call("device"))).content, "fresh");
});
