/** Stable MCP entry point; transports, negotiation, and tool projection have independent owners. */
import { HttpMcpClient } from "./http-client.ts";
import { StdioMcpClient } from "./stdio-client.ts";
import type { McpClient, McpServerConfig } from "./types.ts";

export { buildMcpProcessEnv } from "./environment.ts";
export { encodeMcpMessage, tryDecodeMcpMessage } from "./framing.ts";
export { allocateMcpToolName, createMcpTool } from "./tool-adapter.ts";
export { formatMcpToolResult } from "./tool-results.ts";
export type * from "./types.ts";

export function createMcpClient(
	name: string,
	config: McpServerConfig,
	cwd: string,
): McpClient {
	if (
		config.url ||
		config.type === "http" ||
		config.type === "streamable-http"
	) {
		return new HttpMcpClient(name, config);
	}
	return new StdioMcpClient(name, config, cwd);
}
