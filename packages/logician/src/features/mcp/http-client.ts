import {
	CancellationError,
	CancellationScope,
} from "../../engine/lifecycle/cancellation-scope.ts";
import { expandEnvMap } from "./environment.ts";
import {
	modernHeaders,
	type ParameterHeader,
	parameterHeaders,
} from "./http-headers.ts";
import {
	isObject,
	type McpRequest as JsonRpcRequest,
	McpProtocol,
	McpRpcError,
	rpcError,
	unwrapRpcEnvelope,
} from "./protocol.ts";
import { readRpcResponse } from "./rpc-response.ts";
import { parseMcpToolDefinition } from "./tool-adapter.ts";
import type {
	McpClient,
	McpResourceListResult,
	McpResourceReadResult,
	McpServerConfig,
	McpToolDefinition,
} from "./types.ts";

export class HttpMcpClient implements McpClient {
	readonly name: string;
	private readonly protocol: McpProtocol;
	private readonly toolHeaders = new Map<string, ParameterHeader[]>();
	private readonly lifetime = new AbortController();
	private config: McpServerConfig;
	private nextId = 0;
	private sessionId: string | null = null;
	private timeoutMs: number;

	constructor(name: string, config: McpServerConfig) {
		this.name = name;
		this.protocol = new McpProtocol(config.protocol);
		this.config = config;
		this.timeoutMs = Number(config.timeout || 30) * 1000;
	}

	async initialize(): Promise<void> {
		await this.protocol.initialize(
			"http",
			(method, params) => this.rpc(method, params),
			() => this.notify("notifications/initialized"),
		);
	}

	async listTools(options?: {
		signal?: AbortSignal;
	}): Promise<McpToolDefinition[]> {
		options?.signal?.throwIfAborted();
		if (!this.protocol.supportsTools) return [];
		const tools: McpToolDefinition[] = [];
		const headers = new Map<string, ParameterHeader[]>();
		let cursor: string | undefined;
		do {
			const result = await this.rpc(
				"tools/list",
				cursor ? { cursor } : undefined,
				options?.signal,
			);
			const rawTools = Array.isArray(result.tools) ? result.tools : [];
			for (const raw of rawTools) {
				const tool = parseMcpToolDefinition(raw);
				if (this.protocol.modern) {
					try {
						headers.set(tool.name, parameterHeaders(tool.inputSchema));
					} catch (error) {
						console.warn(
							`MCP ${this.name}: excluding invalid tool ${tool.name}: ${String(error)}`,
						);
						continue;
					}
				}
				tools.push(tool);
			}
			cursor =
				typeof result.nextCursor === "string" ? result.nextCursor : undefined;
		} while (cursor);
		this.toolHeaders.clear();
		for (const [name, entries] of headers) this.toolHeaders.set(name, entries);
		return tools;
	}

	async listResources(cursor?: string): Promise<McpResourceListResult> {
		const params: Record<string, unknown> = cursor ? { cursor } : {};
		const result = await this.rpc("resources/list", params);
		const resources = Array.isArray(result.resources) ? result.resources : [];
		const nextCursor =
			typeof result.nextCursor === "string" ? result.nextCursor : undefined;
		return { resources, nextCursor };
	}

	async readResource(uri: string): Promise<McpResourceReadResult> {
		const result = await this.rpc("resources/read", { uri });
		const contents = Array.isArray(result.contents) ? result.contents : [];
		return { mimeType: result.mimeType as string | undefined, contents };
	}

	async callTool(
		name: string,
		args: Record<string, unknown>,
		options?: { signal?: AbortSignal },
	): Promise<unknown> {
		options?.signal?.throwIfAborted();
		if (this.protocol.modern && !this.toolHeaders.has(name)) {
			await this.listTools(options);
			if (!this.toolHeaders.has(name))
				throw new Error(`Unknown or invalid MCP HTTP tool: ${name}`);
		}
		return this.rpc("tools/call", { name, arguments: args }, options?.signal);
	}

	close(): void {
		this.lifetime.abort(
			new CancellationError("MCP HTTP client closed", "shutdown", "MCP HTTP"),
		);
		this.sessionId = null;
	}

	private async rpc(
		method: string,
		params?: Record<string, unknown>,
		parent?: AbortSignal,
	): Promise<Record<string, unknown>> {
		const id = ++this.nextId;
		const request: JsonRpcRequest = { jsonrpc: "2.0", id, method };
		request.params = this.protocol.params(params);
		return this.send(request, id, parent);
	}

	private async notify(
		method: string,
		params?: Record<string, unknown>,
	): Promise<void> {
		const request: JsonRpcRequest = { jsonrpc: "2.0", method };
		if (params) request.params = params;
		await this.send(request, undefined);
	}

	private async send(
		request: JsonRpcRequest,
		id: number | undefined,
		parent?: AbortSignal,
	): Promise<Record<string, unknown>> {
		if (!this.config.url) throw new Error("HTTP MCP server is missing url");
		const url = this.config.url;
		const scope = new CancellationScope({
			operation: `MCP HTTP ${request.method}`,
			parent: parent
				? AbortSignal.any([parent, this.lifetime.signal])
				: this.lifetime.signal,
			timeoutMs: this.timeoutMs,
		});
		return scope.run(async signal => {
			const response = await fetch(url, {
				method: "POST",
				headers: this.headers(request),
				body: JSON.stringify(request),
				signal,
			});
			signal.throwIfAborted();
			const sessionId = response.headers.get("Mcp-Session-Id");
			if (!this.protocol.modern && sessionId && !this.sessionId)
				this.sessionId = sessionId;
			if (!response.ok) {
				const text = await response.text();
				let envelope: unknown = {};
				try {
					envelope = JSON.parse(text);
				} catch {}
				if (
					isObject(envelope) &&
					envelope.id !== undefined &&
					envelope.id !== id
				)
					throw new Error(`MCP response did not match request ${id}`);
				const error = rpcError(envelope, response.status);
				if (error) throw error;
				throw new McpRpcError(
					`MCP HTTP ${response.status}: ${text.slice(0, 600)}`,
					undefined,
					undefined,
					response.status,
				);
			}
			if (id === undefined) {
				await response.body?.cancel();
				return {};
			}
			const envelope = await readRpcResponse(response, id, signal);
			return unwrapRpcEnvelope(envelope);
		});
	}

	private headers(request: JsonRpcRequest): Record<string, string> {
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			...expandEnvMap(this.config.headers || {}),
		};
		// Protocol-owned headers cannot be overridden by configured casing variants.
		for (const name of Object.keys(headers))
			if (
				/^mcp-(?:protocol-version|session-id|method|name|param-.*)$/i.test(name)
			)
				delete headers[name];
		if (this.protocol.modern) {
			Object.assign(
				headers,
				modernHeaders(
					request,
					this.protocol.version,
					this.toolHeaders.get(String(request.params?.name)),
				),
			);
		} else {
			headers["MCP-Protocol-Version"] = this.protocol.version;
			if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
		}
		return headers;
	}
}
