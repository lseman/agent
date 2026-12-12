import type { Tool } from "../../engine/index.ts";
import { normalizeMcpToolResult } from "./tool-results.ts";
import type { McpClient, McpToolDefinition } from "./types.ts";

export function createMcpTool(
	client: McpClient,
	def: McpToolDefinition,
	exposedName = safeToolName(def.name),
): Tool {
	const safeName = safeToolName(def.name);
	const qualifiedName = `mcp__${safeToolName(client.name)}__${safeName}`;
	return {
		name: exposedName,
		origin: { kind: "mcp", server: client.name, tool: def.name },
		label: def.title
			? `MCP: ${def.title}`
			: `MCP: ${def.name} (${client.name})`,
		description:
			def.description || `MCP tool '${def.name}' from server '${client.name}'.`,
		promptSnippet:
			def.description || `MCP tool '${def.name}' from server '${client.name}'.`,
		promptGuidelines: [
			`Prefer ${exposedName} when its specialized MCP capability directly matches the task.`,
		],
		hookAliases: [qualifiedName],
		parameters: def.inputSchema,
		execute: async (args, ctx) => {
			ctx.signal?.throwIfAborted();
			const result = await client.callTool(def.name, args, {
				signal: ctx.signal,
			});
			ctx.signal?.throwIfAborted();
			return normalizeMcpToolResult(result);
		},
	};
}

export function allocateMcpToolName(
	requestedName: string,
	serverName: string,
	usedNames: ReadonlySet<string>,
): string {
	const shortName = safeToolName(requestedName);
	if (!usedNames.has(shortName)) return shortName;

	const qualifiedName = `${safeToolName(serverName)}__${shortName}`;
	if (!usedNames.has(qualifiedName)) return qualifiedName;

	let suffix = 2;
	while (usedNames.has(`${qualifiedName}__${suffix}`)) suffix++;
	return `${qualifiedName}__${suffix}`;
}

export function parseMcpToolDefinition(raw: unknown): McpToolDefinition {
	const item =
		raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const inputSchema = item.inputSchema ||
		item.input_schema || { type: "object", properties: {} };
	return {
		name: String(item.name || "unknown_tool"),
		title: typeof item.title === "string" ? item.title : undefined,
		description: String(item.description || ""),
		inputSchema:
			inputSchema && typeof inputSchema === "object"
				? (inputSchema as Record<string, unknown>)
				: { type: "object", properties: {} },
	};
}

function safeToolName(value: string): string {
	// OpenAI/Anthropic tool names allow hyphens. Preserve them because plugin
	// startup hooks refer to the Claude MCP namespace verbatim (for example
	// plugin_context-mode_context-mode); rewriting it makes valid guidance call
	// a tool name that does not exist.
	const safe = value.replace(/[^a-zA-Z0-9_-]/g, "_");
	return /^[a-zA-Z_]/.test(safe) ? safe : `_${safe}`;
}
