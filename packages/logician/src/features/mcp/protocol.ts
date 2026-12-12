export const MODERN_MCP_VERSION = "2026-07-28";
export const LEGACY_MCP_VERSIONS = [
	"2025-11-25",
	"2025-06-18",
	"2025-03-26",
	"2024-11-05",
] as const;
export type McpProtocolMode = "auto" | "modern" | "legacy";
export interface McpRequest {
	jsonrpc: "2.0";
	id?: number;
	method: string;
	params?: Record<string, unknown>;
}

/** Carries structured protocol errors through transport and negotiation. */
export class McpRpcError extends Error {
	constructor(
		message: string,
		readonly code?: number,
		readonly data?: unknown,
		readonly httpStatus?: number,
	) {
		super(message);
		this.name = "McpRpcError";
	}
	get modern(): boolean {
		return (
			this.code !== undefined && [-32020, -32021, -32022].includes(this.code)
		);
	}
}

export function rpcError(
	envelope: unknown,
	httpStatus?: number,
): McpRpcError | undefined {
	if (!isObject(envelope)) return undefined;
	const error = envelope.error;
	if (!error || typeof error !== "object") return undefined;
	const value = error as Record<string, unknown>;
	return new McpRpcError(
		`MCP error ${String(value.code ?? "?")}: ${String(value.message ?? "Request failed")}`,
		typeof value.code === "number" ? value.code : undefined,
		value.data,
		httpStatus,
	);
}

export function unwrapRpcEnvelope(
	envelope: Record<string, unknown>,
): Record<string, unknown> {
	const error = rpcError(envelope);
	if (error) throw error;
	const result = envelope.result;
	if (isObject(result) && result.resultType === "input_required")
		throw new McpRpcError(
			"MCP request requires client input or continuation that this client has not enabled",
			-32021,
		);
	return result && typeof result === "object" && !Array.isArray(result)
		? (result as Record<string, unknown>)
		: {};
}

type Exchange = (
	method: string,
	params?: Record<string, unknown>,
	probe?: boolean,
) => Promise<Record<string, unknown>>;

/** Negotiates once, before execution. No tool request is retried by this module. */
export class McpProtocol {
	private modernMode = true;
	private selectedVersion: string = MODERN_MCP_VERSION;
	private ready?: Promise<void>;
	private capabilities?: Record<string, unknown>;
	readonly mode: McpProtocolMode;
	constructor(mode: McpProtocolMode = "auto") {
		if (!["auto", "modern", "legacy"].includes(mode))
			throw new Error("MCP protocol must be auto, modern, or legacy");
		this.mode = mode;
	}
	get modern(): boolean {
		return this.modernMode;
	}
	get supportsTools(): boolean {
		return (
			this.capabilities === undefined ||
			Object.hasOwn(this.capabilities, "tools")
		);
	}
	get version(): string {
		return this.selectedVersion;
	}
	params(params: Record<string, unknown> = {}): Record<string, unknown> {
		if (!this.modernMode) return params;
		return {
			...params,
			_meta: {
				...(isObject(params._meta) ? params._meta : {}),
				"io.modelcontextprotocol/protocolVersion": this.selectedVersion,
				"io.modelcontextprotocol/clientInfo": {
					name: "logician",
					version: "0.2.0",
				},
				"io.modelcontextprotocol/clientCapabilities": {},
			},
		};
	}
	initialize(
		transport: "stdio" | "http",
		exchange: Exchange,
		notify: () => Promise<void>,
	): Promise<void> {
		if (!this.ready)
			this.ready = this.negotiate(transport, exchange, notify).catch(error => {
				this.ready = undefined;
				throw error;
			});
		return this.ready;
	}
	private async negotiate(
		transport: "stdio" | "http",
		exchange: Exchange,
		notify: () => Promise<void>,
	): Promise<void> {
		const legacyVersions = LEGACY_MCP_VERSIONS.filter(
			version => transport === "stdio" || version !== "2024-11-05",
		);
		const legacyVersion: string = LEGACY_MCP_VERSIONS[0];
		this.capabilities = undefined;
		if (this.mode !== "legacy") {
			this.modernMode = true;
			this.selectedVersion = MODERN_MCP_VERSION;
			try {
				const result = await exchange("server/discover", {}, true);
				const versions = Array.isArray(result.supportedVersions)
					? result.supportedVersions.filter(
							(value): value is string => typeof value === "string",
						)
					: undefined;
				if (versions?.includes(MODERN_MCP_VERSION)) {
					this.capabilities = isObject(result.capabilities)
						? result.capabilities
						: undefined;
					return;
				}
				if (versions)
					throw new McpRpcError(
						`MCP server does not support ${MODERN_MCP_VERSION}`,
						-32022,
						{ supported: versions },
					);
				throw new McpRpcError(
					"MCP server returned no modern discovery result",
					-32601,
				);
			} catch (error) {
				const eligible =
					error instanceof McpRpcError &&
					!error.modern &&
					(transport === "stdio" ||
						error.httpStatus === 400 ||
						error.httpStatus === 404 ||
						error.httpStatus === 405 ||
						(error.httpStatus === undefined &&
							[-32600, -32601, -32602].includes(error.code ?? 0)));
				// Silent legacy stdio servers can ignore a discovery probe. Connection
				// failure, shutdown, and recognized modern errors are not fallbacks.
				const probeTimeout =
					transport === "stdio" &&
					error instanceof Error &&
					"kind" in error &&
					error.kind === "timeout";
				if (this.mode !== "auto" || (!eligible && !probeTimeout)) throw error;
			}
		}
		this.modernMode = false;
		this.selectedVersion = legacyVersion;
		const result = await exchange("initialize", {
			protocolVersion: legacyVersion,
			capabilities: {},
			clientInfo: { name: "logician", version: "0.2.0" },
		});
		if (typeof result.protocolVersion === "string") {
			if (
				!(legacyVersions as readonly string[]).includes(result.protocolVersion)
			)
				throw new Error(
					`Unsupported negotiated MCP version: ${result.protocolVersion}`,
				);
			this.selectedVersion = result.protocolVersion;
		}
		this.capabilities = isObject(result.capabilities)
			? result.capabilities
			: undefined;
		await notify();
	}
}

export function isObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}
