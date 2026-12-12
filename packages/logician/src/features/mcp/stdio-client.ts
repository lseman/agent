import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { resolve } from "node:path";
import {
	CancellationError,
	CancellationScope,
} from "../../engine/lifecycle/cancellation-scope.ts";
import { buildMcpProcessEnv } from "./environment.ts";
import { encodeMcpMessage, tryDecodeMcpMessage } from "./framing.ts";
import {
	type McpRequest as JsonRpcRequest,
	McpProtocol,
	unwrapRpcEnvelope,
} from "./protocol.ts";
import { parseMcpToolDefinition } from "./tool-adapter.ts";
import type {
	McpClient,
	McpResourceListResult,
	McpResourceReadResult,
	McpServerConfig,
	McpToolDefinition,
} from "./types.ts";

interface PendingRequest {
	resolve: (value: Record<string, unknown>) => void;
	reject: (error: Error) => void;
}

export class StdioMcpClient implements McpClient {
	readonly name: string;
	private readonly protocol: McpProtocol;
	private readonly lifetime = new AbortController();
	private config: McpServerConfig;
	private proc: ChildProcessWithoutNullStreams | null = null;
	private initializing?: Promise<void>;
	private nextId = 0;
	private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
	private pending = new Map<number, PendingRequest>();
	private stderr = "";
	private cwd: string;
	private timeoutMs: number;

	constructor(name: string, config: McpServerConfig, cwd: string) {
		this.name = name;
		this.protocol = new McpProtocol(config.protocol);
		this.config = config;
		this.cwd = cwd;
		this.timeoutMs = Number(config.timeout || 30) * 1000;
	}

	initialize(): Promise<void> {
		if (!this.initializing)
			this.initializing = this.open().catch(error => {
				this.close();
				throw error;
			});
		return this.initializing;
	}
	private async open(): Promise<void> {
		this.lifetime.signal.throwIfAborted();
		if (!this.config.command) {
			throw new Error("stdio MCP server is missing command");
		}
		this.proc = spawn(this.config.command, this.config.args || [], {
			cwd: this.config.cwd ? resolve(this.cwd, this.config.cwd) : this.cwd,
			env: buildMcpProcessEnv(this.config.env || {}),
			stdio: "pipe",
		});
		this.proc.on("error", error => {
			this.lifetime.abort(error);
			this.rejectPending(error);
		});
		this.proc.stdin.on("error", error => {
			this.lifetime.abort(error);
			this.rejectPending(error);
		});
		this.proc.stdout.on("data", chunk => this.handleStdout(chunk));
		this.proc.stderr.on("data", chunk => {
			this.stderr = `${this.stderr}${chunk.toString("utf8")}`.slice(-2000);
		});
		this.proc.on("exit", (code, signal) => {
			const suffix = this.stderr.trim() ? `: ${this.stderr.trim()}` : "";
			const exitStatus = signal || (code ?? "unknown");
			const error = new Error(`MCP server exited (${exitStatus})${suffix}`);
			this.lifetime.abort(error);
			this.rejectPending(error);
			this.proc = null;
		});

		await this.protocol.initialize(
			"stdio",
			(method, params, probe) =>
				this.rpc(
					method,
					params,
					undefined,
					probe ? Math.min(this.timeoutMs, 500) : undefined,
				),
			async () => this.notify("notifications/initialized"),
		);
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

	async listTools(options?: {
		signal?: AbortSignal;
	}): Promise<McpToolDefinition[]> {
		options?.signal?.throwIfAborted();
		if (!this.protocol.supportsTools) return [];
		const tools: McpToolDefinition[] = [];
		let cursor: string | undefined;
		do {
			const result = await this.rpc(
				"tools/list",
				cursor ? { cursor } : undefined,
				options?.signal,
			);
			const rawTools = Array.isArray(result.tools) ? result.tools : [];
			for (const raw of rawTools) {
				tools.push(parseMcpToolDefinition(raw));
			}
			cursor =
				typeof result.nextCursor === "string" ? result.nextCursor : undefined;
		} while (cursor);
		return tools;
	}

	async callTool(
		name: string,
		args: Record<string, unknown>,
		options?: { signal?: AbortSignal },
	): Promise<unknown> {
		return this.rpc("tools/call", { name, arguments: args }, options?.signal);
	}

	close(): void {
		this.lifetime.abort(
			new CancellationError("MCP stdio client closed", "shutdown", "MCP stdio"),
		);
		if (!this.proc) return;
		this.proc.kill();
		this.proc = null;
	}

	private rejectPending(error: Error): void {
		for (const pending of this.pending.values()) pending.reject(error);
		this.pending.clear();
	}

	private async rpc(
		method: string,
		params?: Record<string, unknown>,
		parent?: AbortSignal,
		timeoutMs = this.timeoutMs,
	): Promise<Record<string, unknown>> {
		this.lifetime.signal.throwIfAborted();
		if (!this.proc) throw new Error("MCP server is not running");
		const id = ++this.nextId;
		const request: JsonRpcRequest = { jsonrpc: "2.0", id, method };
		request.params = this.protocol.params(params);
		const payload = encodeMcpMessage(request);
		const scope = new CancellationScope({
			operation: `MCP stdio ${method}`,
			parent: parent
				? AbortSignal.any([parent, this.lifetime.signal])
				: this.lifetime.signal,
			timeoutMs,
		});
		try {
			return await scope.run(
				() =>
					new Promise<Record<string, unknown>>((resolve, reject) => {
						this.pending.set(id, { resolve, reject });
						this.proc?.stdin.write(payload);
					}),
			);
		} catch (error) {
			if (scope.signal.aborted && this.pending.has(id))
				this.notify("notifications/cancelled", {
					requestId: id,
					reason: "Client cancelled the request",
				});
			throw error;
		} finally {
			this.pending.delete(id);
		}
	}

	private notify(method: string, params?: Record<string, unknown>): void {
		if (!this.proc) return;
		const request: JsonRpcRequest = { jsonrpc: "2.0", method };
		if (params) request.params = params;
		this.proc.stdin.write(encodeMcpMessage(request));
	}

	private handleStdout(chunk: Buffer): void {
		this.buffer = Buffer.concat([this.buffer, chunk]);
		while (true) {
			let parsed: {
				message: Record<string, unknown>;
				rest: Buffer;
			} | null;
			try {
				parsed = tryDecodeMcpMessage(this.buffer);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				for (const pending of this.pending.values()) {
					pending.reject(new Error(`MCP decode failed: ${message}`));
				}
				this.pending.clear();
				this.close();
				return;
			}
			if (!parsed) return;
			this.buffer = parsed.rest;
			this.handleMessage(parsed.message);
		}
	}

	private handleMessage(message: Record<string, unknown>): void {
		const id = typeof message.id === "number" ? message.id : undefined;
		if (id === undefined) return;
		const pending = this.pending.get(id);
		if (!pending) return;
		this.pending.delete(id);
		try {
			pending.resolve(unwrapRpcEnvelope(message));
		} catch (error) {
			pending.reject(error instanceof Error ? error : new Error(String(error)));
		}
	}
}
