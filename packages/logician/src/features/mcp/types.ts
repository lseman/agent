import type { McpProtocolMode } from "./protocol.ts";

export interface McpServerConfig {
	protocol?: McpProtocolMode;
	enabled?: boolean;
	type?: string;
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
	url?: string;
	headers?: Record<string, string>;
	timeout?: number;
}

interface McpResource {
	uri: string;
	name: string;
	description?: string;
	mimeType?: string;
}

export interface McpResourceListResult {
	resources: McpResource[];
	nextCursor?: string;
}

export interface McpResourceReadResult {
	mimeType?: string;
	contents: Array<{ text?: string; blob?: string }>;
}
export interface McpToolDefinition {
	name: string;
	title?: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export interface McpClient {
	name: string;
	initialize(): Promise<void>;
	listTools(options?: { signal?: AbortSignal }): Promise<McpToolDefinition[]>;
	callTool(
		name: string,
		args: Record<string, unknown>,
		options?: { signal?: AbortSignal },
	): Promise<unknown>;
	listResources?(cursor?: string): Promise<McpResourceListResult>;
	readResource?(uri: string): Promise<McpResourceReadResult>;
	close(): void;
}
