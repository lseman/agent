import { test } from "bun:test";
import assert from "node:assert/strict";
import { CancellationError } from "../../../engine/index.ts";
import {
	allocateMcpToolName,
	buildMcpProcessEnv,
	createMcpClient,
	createMcpTool,
	encodeMcpMessage,
	formatMcpToolResult,
	tryDecodeMcpMessage,
} from "../../../features/mcp/client.ts";

void test("stdio MCP environment exposes credentials only when configured", () => {
	const parent = {
		PATH: "/bin",
		HOME: "/home/test",
		AWS_SECRET_ACCESS_KEY: "secret",
		EXPLICIT_TOKEN: "token",
	};
	const minimal = buildMcpProcessEnv({}, parent);
	assert.equal(minimal.PATH, "/bin");
	assert.equal(minimal.HOME, "/home/test");
	assert.equal(minimal.AWS_SECRET_ACCESS_KEY, undefined);
	const configured = buildMcpProcessEnv(
		{ MCP_TOKEN: "$" + "{EXPLICIT_TOKEN}" },
		parent,
	);
	assert.equal(configured.MCP_TOKEN, "token");
});

void test("MCP tools expose concise names and retain qualified hook aliases", () => {
	const client = {
		name: "plugin_context-mode_context-mode",
		callTool: async () => ({}),
	};
	const description =
		"Gather without flooding context. This full routing guidance must remain visible beyond eighty characters.";
	const tool = createMcpTool(client as never, {
		name: "ctx_batch_execute",
		description,
		inputSchema: { type: "object", properties: {} },
	}) as {
		name: string;
		origin: { kind: string; server: string; tool: string };
		promptSnippet: string;
		hookAliases: string[];
	};

	assert.equal(tool.name, "ctx_batch_execute");
	assert.deepEqual(tool.origin, {
		kind: "mcp",
		server: "plugin_context-mode_context-mode",
		tool: "ctx_batch_execute",
	});
	assert.deepEqual(tool.hookAliases, [
		"mcp__plugin_context-mode_context-mode__ctx_batch_execute",
	]);
	assert.equal(tool.promptSnippet, description);
});

void test("MCP tool name allocation qualifies only collisions", () => {
	const used = new Set(["read", "search", "server__search"]);
	assert.equal(
		allocateMcpToolName("ctx_execute", "context-mode", used),
		"ctx_execute",
	);
	assert.equal(
		allocateMcpToolName("search", "server", used),
		"server__search__2",
	);
});

void test("stdio MCP requests use newline-delimited JSON-RPC", () => {
	const encoded = encodeMcpMessage({
		jsonrpc: "2.0",
		id: 1,
		method: "initialize",
	});
	assert.equal(encoded.toString("utf8").endsWith("\n"), true);
	assert.equal(encoded.toString("utf8").includes("Content-Length"), false);
	assert.equal(tryDecodeMcpMessage(encoded)?.message.method, "initialize");
});

void test("MCP object results use compact JSON in model context", () => {
	assert.equal(
		formatMcpToolResult({
			items: [{ path: "src/index.ts", line: 42 }],
			more: 3,
		}),
		'{"items":[{"path":"src/index.ts","line":42}],"more":3}',
	);
	assert.equal(
		formatMcpToolResult({ isError: true, code: "failed" }),
		'Error: {"isError":true,"code":"failed"}',
	);
});

void test("HTTP MCP deadlines reject with the shared typed cancellation reason", async () => {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
	const client = createMcpClient(
		"slow-http",
		{ type: "http", url: "http://mcp.invalid", timeout: 0.005 },
		process.cwd(),
	);
	try {
		await assert.rejects(
			client.initialize(),
			(error: unknown) =>
				error instanceof CancellationError && error.kind === "timeout",
		);
	} finally {
		globalThis.fetch = originalFetch;
		client.close();
	}
});

void test("stdio MCP deadlines use the same cancellation module", async () => {
	const client = createMcpClient(
		"slow-stdio",
		{
			type: "stdio",
			command: process.execPath,
			args: ["-e", "process.stdin.resume()"],
			timeout: 0.01,
		},
		process.cwd(),
	);
	try {
		await assert.rejects(
			client.initialize(),
			(error: unknown) =>
				error instanceof CancellationError && error.kind === "timeout",
		);
	} finally {
		client.close();
	}
});

void test("closing an HTTP MCP client cancels in-flight requests and rejects new ones", async () => {
	const originalFetch = globalThis.fetch;
	const entered = Promise.withResolvers<AbortSignal>();
	globalThis.fetch = ((_input: unknown, init?: RequestInit) => {
		if (init?.signal) entered.resolve(init.signal);
		return new Promise(() => {});
	}) as unknown as typeof fetch;
	const client = createMcpClient(
		"closing-http",
		{ type: "http", url: "http://mcp.invalid", timeout: 30 },
		process.cwd(),
	);
	try {
		const pending = client.initialize();
		const rejection = assert.rejects(
			pending,
			(error: unknown) =>
				error instanceof CancellationError && error.kind === "shutdown",
		);
		const signal = await entered.promise;
		client.close();
		await rejection;
		assert.equal(signal.aborted, true);
		await assert.rejects(
			client.listTools(),
			(error: unknown) =>
				error instanceof CancellationError && error.kind === "shutdown",
		);
	} finally {
		globalThis.fetch = originalFetch;
		client.close();
	}
});

void test("MCP adapters preserve structured output, failures, and cancellation signals", async () => {
	const signal = new AbortController().signal;
	const client = {
		name: "typed",
		callTool: async (
			_name: string,
			_args: Record<string, unknown>,
			options?: { signal?: AbortSignal },
		) => {
			assert.equal(options?.signal, signal);
			return {
				content: [],
				structuredContent: { passed: false, errors: ["broken"] },
				isError: true,
			};
		},
	};
	const tool = createMcpTool(client as never, {
		name: "verify",
		description: "Verify",
		inputSchema: { type: "object" },
	});
	const result = await tool.execute({}, { signal });
	assert.equal(typeof result, "object");
	if (typeof result !== "string") {
		assert.equal(result.isError, true);
		assert.match(result.content, /broken/);
		assert.deepEqual(result.details?.structuredContent, {
			passed: false,
			errors: ["broken"],
		});
	}
	for (const value of [false, 0, null, [1, 2], { count: 3 }])
		assert.equal(
			formatMcpToolResult({ content: [], structuredContent: value }),
			JSON.stringify(value),
		);
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(tool.execute({}, { signal: controller.signal }));
});

void test("HTTP MCP stops reading an open SSE stream once its matching response arrives", async () => {
	let cancelled = false;
	const originalFetch = globalThis.fetch;
	const bytes = new TextEncoder();
	globalThis.fetch = (async (_input: unknown, options?: RequestInit) => {
		const request = JSON.parse(String(options?.body));
		if (request.method === "notifications/initialized")
			return new Response(null, { status: 202 });
		if (request.method === "initialize")
			return Response.json({
				jsonrpc: "2.0",
				id: request.id,
				result: { protocolVersion: "2025-03-26" },
			});
		return new Response(
			new ReadableStream({
				start(controller) {
					controller.enqueue(
						bytes.encode(
							'event: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n',
						),
					);
					const text = JSON.stringify({
						jsonrpc: "2.0",
						id: request.id,
						result: { content: [{ type: "text", text: "ready ✓" }] },
					});
					for (const byte of bytes.encode(`data: ${text}\r\n\r\n`))
						controller.enqueue(new Uint8Array([byte]));
				},
				cancel() {
					cancelled = true;
				},
			}),
			{ headers: { "Content-Type": "text/event-stream" } },
		);
	}) as typeof fetch;
	const client = createMcpClient(
		"stream",
		{ type: "http", url: "http://mcp.invalid", timeout: 1 },
		process.cwd(),
	);
	try {
		await client.initialize();
		const result = await client.callTool("work", {});
		assert.match(formatMcpToolResult(result), /ready ✓/);
		assert.equal(cancelled, true);
	} finally {
		client.close();
		globalThis.fetch = originalFetch;
	}
});

void test("stdio MCP cancellation notifies the server and keeps the connection usable", async () => {
	const script = `let buffer=""; let cancelled=false;
 process.stdin.setEncoding("utf8");
 process.stdin.on("data",chunk=>{buffer+=chunk;let newline;
 while((newline=buffer.indexOf("\\n"))>=0){const line=buffer.slice(0,newline);buffer=buffer.slice(newline+1);if(!line)continue;const message=JSON.parse(line);
 const send=result=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:message.id,result})+"\\n");
 if(message.method==="initialize")send({protocolVersion:"2025-03-26"});
 if(message.method==="tools/call")process.stdout.write(JSON.stringify({jsonrpc:"2.0",method:"started"})+"\\n");
 if(message.method==="notifications/cancelled")cancelled=true;
 if(message.method==="tools/list")send({tools:[{name:cancelled?"cancel_seen":"missing_cancel",inputSchema:{type:"object"}}]});
 }});`;
	const client = createMcpClient(
		"cancel-stdio",
		{ command: process.execPath, args: ["-e", script], timeout: 1 },
		process.cwd(),
	);
	try {
		await client.initialize();
		const parent = new AbortController();
		const work = client.callTool("wait", {}, { signal: parent.signal }).then(
			() => undefined,
			error => error,
		);
		// Let the scoped operation admit its write, without depending on a timer or
		// cancelling before there is an RPC for the server to observe.
		await Promise.resolve();
		await Promise.resolve();
		parent.abort(new Error("user paused"));
		const error = await work;
		assert.equal(error.message, "user paused");
		const tools = await client.listTools();
		assert.equal(tools[0]?.name, "cancel_seen");
	} finally {
		client.close();
	}
});
