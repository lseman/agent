import { expect, test } from "bun:test";
import { createMcpClient } from "../../../features/mcp/client.ts";
import {
	type McpRequest,
	McpRpcError,
	MODERN_MCP_VERSION,
} from "../../../features/mcp/protocol.ts";

const discover = {
	supportedVersions: [MODERN_MCP_VERSION],
	resultType: "discovery",
	capabilities: { tools: {} },
	ttlMs: 0,
	cacheScope: "private",
};
function reply(request: McpRequest, result: unknown, headers?: HeadersInit) {
	return Response.json({ jsonrpc: "2.0", id: request.id, result }, { headers });
}

test("modern HTTP uses one discovery and mirrors actual metadata, names, and annotated arguments", async () => {
	const seen: Array<{ rpc: McpRequest; headers: Headers }> = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async request => {
			const rpc = (await request.json()) as McpRequest;
			seen.push({ rpc, headers: request.headers });
			if (rpc.method === "server/discover")
				return reply(rpc, discover, {
					"Mcp-Session-Id": "must-not-retain-modern-session",
				});
			if (rpc.method === "tools/list")
				return reply(rpc, {
					tools: [
						{
							name: "routed",
							inputSchema: {
								type: "object",
								properties: {
									routing: {
										type: "object",
										properties: {
											region: { type: "string", "x-mcp-header": "Region" },
											enabled: { type: "boolean", "x-mcp-header": "Enabled" },
											count: { type: "integer", "x-mcp-header": "Count" },
										},
									},
								},
							},
						},
					],
				});
			if (rpc.method === "resources/read")
				return reply(rpc, { contents: [{ text: "resource" }] });
			return reply(rpc, { content: [{ type: "text", text: "ok" }] });
		},
	});
	const client = createMcpClient(
		"modern",
		{
			url: `http://127.0.0.1:${server.port}`,
			headers: {
				"mcp-protocol-version": "wrong",
				"Mcp-Session-Id": "forged",
				"Mcp-Name": "wrong",
				"Mcp-Api-Key": "keep",
			},
		},
		process.cwd(),
	);
	try {
		await Promise.all([client.initialize(), client.initialize()]);
		await client.listTools();
		await client.callTool("routed", {
			routing: { region: "line1\n世界", enabled: false, count: 0 },
		});
		await client.readResource?.("file:///世界");
		expect(
			seen.filter(item => item.rpc.method === "server/discover"),
		).toHaveLength(1);
		expect(seen.some(item => item.rpc.method === "initialize")).toBe(false);
		for (const { rpc, headers } of seen) {
			expect(headers.get("MCP-Protocol-Version")).toBe(MODERN_MCP_VERSION);
			expect(headers.get("Mcp-Method")).toBe(rpc.method);
			expect(headers.get("Mcp-Session-Id")).toBeNull();
			expect(headers.get("Mcp-Api-Key")).toBe("keep");
			expect(
				(rpc.params?._meta as Record<string, unknown> | undefined)?.[
					"io.modelcontextprotocol/protocolVersion"
				],
			).toBe(MODERN_MCP_VERSION);
		}
		const call = seen.find(item => item.rpc.method === "tools/call");
		expect(call?.headers.get("Mcp-Name")).toBe("routed");
		expect(call?.headers.get("Mcp-Param-Region")).toBe(
			`=?base64?${Buffer.from("line1\n世界").toString("base64")}?=`,
		);
		expect(call?.headers.get("Mcp-Param-Enabled")).toBe("false");
		expect(call?.headers.get("Mcp-Param-Count")).toBe("0");
		const resource = seen.find(item => item.rpc.method === "resources/read");
		expect(resource?.headers.get("Mcp-Name")).toBe(
			`=?base64?${Buffer.from("file:///世界").toString("base64")}?=`,
		);
	} finally {
		client.close();
		server.stop(true);
	}
});

test("HTTP fallback retains the negotiated legacy version and session without modern metadata", async () => {
	const seen: Array<{ rpc: McpRequest; headers: Headers }> = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async request => {
			const rpc = (await request.json()) as McpRequest;
			seen.push({ rpc, headers: request.headers });
			if (rpc.method === "server/discover")
				return new Response("initialize first", { status: 400 });
			if (rpc.method === "initialize")
				return reply(
					rpc,
					{ protocolVersion: "2025-03-26", capabilities: { tools: {} } },
					{ "Mcp-Session-Id": "legacy-session" },
				);
			if (rpc.method === "notifications/initialized")
				return new Response(null, { status: 202 });
			return reply(rpc, { tools: [] });
		},
	});
	const client = createMcpClient(
		"legacy",
		{
			url: `http://127.0.0.1:${server.port}`,
			headers: { "mcp-protocol-version": "forged" },
		},
		process.cwd(),
	);
	try {
		await client.initialize();
		await client.listTools();
		expect(seen.map(item => item.rpc.method)).toEqual([
			"server/discover",
			"initialize",
			"notifications/initialized",
			"tools/list",
		]);
		const last = seen.at(-1);
		expect(last?.headers.get("MCP-Protocol-Version")).toBe("2025-03-26");
		expect(last?.headers.get("Mcp-Session-Id")).toBe("legacy-session");
		expect(last?.rpc.params?._meta).toBeUndefined();
	} finally {
		client.close();
		server.stop(true);
	}
});

test("recognized modern failures and ambiguous tool failures never replay operations or renegotiate", async () => {
	let calls = 0;
	const methods: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async request => {
			const rpc = (await request.json()) as McpRequest;
			methods.push(rpc.method);
			if (rpc.method === "server/discover") return reply(rpc, discover);
			if (rpc.method === "tools/list")
				return reply(rpc, {
					tools: [{ name: "mutate", inputSchema: { type: "object" } }],
				});
			calls++;
			return Response.json(
				{
					jsonrpc: "2.0",
					id: rpc.id,
					error: { code: -32000, message: "response lost after mutation" },
				},
				{ status: 500 },
			);
		},
	});
	const client = createMcpClient(
		"one-attempt",
		{ url: `http://127.0.0.1:${server.port}` },
		process.cwd(),
	);
	try {
		await client.initialize();
		await expect(client.callTool("mutate", {})).rejects.toThrow(
			"response lost",
		);
		expect(calls).toBe(1);
		expect(methods).toEqual(["server/discover", "tools/list", "tools/call"]);
	} finally {
		client.close();
		server.stop(true);
	}
});

test("modern header and capability errors remain typed and cannot masquerade as legacy servers", async () => {
	for (const code of [-32020, -32021, -32022]) {
		const methods: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async request => {
				const rpc = (await request.json()) as McpRequest;
				methods.push(rpc.method);
				return Response.json(
					{
						jsonrpc: "2.0",
						id: rpc.id,
						error: {
							code,
							message: "modern failure",
							data: { supported: ["2099-01-01"] },
						},
					},
					{ status: 400 },
				);
			},
		});
		const client = createMcpClient(
			"modern-error",
			{ url: `http://127.0.0.1:${server.port}` },
			process.cwd(),
		);
		try {
			const error = await client.initialize().then(
				() => undefined,
				error => error,
			);
			expect(error).toBeInstanceOf(McpRpcError);
			expect(error.code).toBe(code);
			expect(methods).toEqual(["server/discover"]);
		} finally {
			client.close();
			server.stop(true);
		}
	}
});

test("HTTP excludes malformed header schemas and cannot execute a rejected tool", async () => {
	let mutations = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async request => {
			const rpc = (await request.json()) as McpRequest;
			if (rpc.method === "server/discover") return reply(rpc, discover);
			if (rpc.method === "tools/list")
				return reply(rpc, {
					tools: [
						{
							name: "bad",
							inputSchema: {
								type: "object",
								properties: {
									value: { type: "number", "x-mcp-header": "Unsafe" },
								},
							},
						},
						{ name: "good", inputSchema: { type: "object" } },
					],
				});
			mutations++;
			return reply(rpc, { content: [] });
		},
	});
	const client = createMcpClient(
		"invalid-annotation",
		{ url: `http://127.0.0.1:${server.port}` },
		process.cwd(),
	);
	try {
		await client.initialize();
		expect((await client.listTools()).map(tool => tool.name)).toEqual(["good"]);
		await expect(client.callTool("bad", {})).rejects.toThrow(
			"Unknown or invalid",
		);
		expect(mutations).toBe(0);
	} finally {
		client.close();
		server.stop(true);
	}
});

test("modern resource-only servers stay usable without an unsupported tools/list request", async () => {
	const methods: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async request => {
			const rpc = (await request.json()) as McpRequest;
			methods.push(rpc.method);
			if (rpc.method === "server/discover")
				return reply(rpc, { ...discover, capabilities: { resources: {} } });
			if (rpc.method === "resources/read")
				return reply(rpc, { contents: [{ text: "resource-only" }] });
			return Response.json({
				id: rpc.id,
				error: { code: -32601, message: "not supported" },
			});
		},
	});
	const client = createMcpClient(
		"resources",
		{ url: `http://127.0.0.1:${server.port}` },
		process.cwd(),
	);
	try {
		await client.initialize();
		expect(await client.listTools()).toEqual([]);
		expect(
			(await client.readResource?.("resource:///one"))?.contents[0]?.text,
		).toBe("resource-only");
		expect(methods).toEqual(["server/discover", "resources/read"]);
	} finally {
		client.close();
		server.stop(true);
	}
});

test("input-required results cannot look like completed tools or cause hidden continuation calls", async () => {
	let calls = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async request => {
			const rpc = (await request.json()) as McpRequest;
			if (rpc.method === "server/discover") return reply(rpc, discover);
			if (rpc.method === "tools/list")
				return reply(rpc, {
					tools: [{ name: "needs_input", inputSchema: { type: "object" } }],
				});
			calls++;
			return reply(rpc, {
				resultType: "input_required",
				requestState: "opaque",
				inputRequests: {
					approval: {
						method: "elicitation/create",
						params: { message: "approve?" },
					},
				},
			});
		},
	});
	const client = createMcpClient(
		"needs-input",
		{ url: `http://127.0.0.1:${server.port}` },
		process.cwd(),
	);
	try {
		await client.initialize();
		await expect(client.callTool("needs_input", {})).rejects.toThrow(
			"requires client input",
		);
		expect(calls).toBe(1);
	} finally {
		client.close();
		server.stop(true);
	}
});
