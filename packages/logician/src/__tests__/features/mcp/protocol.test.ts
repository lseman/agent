import { expect, test } from "bun:test";
import { CancellationError } from "../../../engine/index.ts";
import {
	McpProtocol,
	McpRpcError,
	MODERN_MCP_VERSION,
} from "../../../features/mcp/protocol.ts";

test("modern discovery is shared and every request declares honest per-request capabilities", async () => {
	const protocol = new McpProtocol();
	let calls = 0;
	let notifications = 0;
	const exchange = async () => {
		calls++;
		return { supportedVersions: [MODERN_MCP_VERSION] };
	};
	await Promise.all([
		protocol.initialize("http", exchange, async () => {
			notifications++;
		}),
		protocol.initialize("http", exchange, async () => {
			notifications++;
		}),
	]);
	expect(calls).toBe(1);
	expect(notifications).toBe(0);
	expect(
		protocol.params({
			_meta: {
				custom: "preserved",
				"io.modelcontextprotocol/protocolVersion": "wrong",
			},
		}),
	).toEqual({
		_meta: {
			custom: "preserved",
			"io.modelcontextprotocol/protocolVersion": MODERN_MCP_VERSION,
			"io.modelcontextprotocol/clientInfo": {
				name: "logician",
				version: "0.2.0",
			},
			"io.modelcontextprotocol/clientCapabilities": {},
		},
	});
});

test("legacy fallback selects and checks the negotiated version", async () => {
	const protocol = new McpProtocol();
	const methods: string[] = [];
	let notifications = 0;
	await protocol.initialize(
		"http",
		async method => {
			methods.push(method);
			if (method === "server/discover")
				throw new McpRpcError("legacy", undefined, undefined, 400);
			return { protocolVersion: "2025-03-26" };
		},
		async () => {
			notifications++;
		},
	);
	expect(methods).toEqual(["server/discover", "initialize"]);
	expect(notifications).toBe(1);
	expect(protocol.modern).toBe(false);
	expect(protocol.version).toBe("2025-03-26");
	expect(protocol.params({ x: 1 })).toEqual({ x: 1 });
});

test("recognized modern errors, authentication failures, server failures, and shutdown cannot trigger silent fallback", async () => {
	for (const error of [
		new McpRpcError("headers", -32020, undefined, 400),
		new McpRpcError("capability", -32021, undefined, 400),
		new McpRpcError("future", -32022, { supported: ["2099-01-01"] }, 400),
		new McpRpcError("auth", undefined, undefined, 401),
		new McpRpcError("forbidden", undefined, undefined, 403),
		new McpRpcError("server", undefined, undefined, 500),
		new CancellationError("closed", "shutdown", "test"),
	]) {
		const protocol = new McpProtocol();
		let calls = 0;
		await expect(
			protocol.initialize(
				"http",
				async () => {
					calls++;
					throw error;
				},
				async () => {},
			),
		).rejects.toBe(error);
		expect(calls).toBe(1);
	}
});

test("explicit modes and advertised legacy versions do not guess unsupported protocol behavior", async () => {
	const protocol = new McpProtocol("legacy");
	const methods: string[] = [];
	await protocol.initialize(
		"http",
		async method => {
			methods.push(method);
			return { protocolVersion: "2025-11-25" };
		},
		async () => {},
	);
	expect(methods).toEqual(["initialize"]);
	const strict = new McpProtocol("modern");
	await expect(
		strict.initialize(
			"http",
			async () => {
				throw new McpRpcError("old", -32601);
			},
			async () => {},
		),
	).rejects.toThrow("old");
	const advertised = new McpProtocol();
	const calls: string[] = [];
	await expect(
		advertised.initialize(
			"http",
			async method => {
				calls.push(method);
				throw new McpRpcError("versions", -32022, {
					supported: ["2025-06-18"],
				});
			},
			async () => {},
		),
	).rejects.toThrow("versions");
	expect(calls).toEqual(["server/discover"]);
	const invalid = new McpProtocol("legacy");
	await expect(
		invalid.initialize(
			"stdio",
			async () => ({ protocolVersion: "2099-01-01" }),
			async () => {},
		),
	).rejects.toThrow("Unsupported negotiated");
});
