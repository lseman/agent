import type { Tool } from "../../contracts/messages.ts";
import { ToolRegistry } from "../../tools/registry.ts";
import type { ToolResultCache } from "../../tools/tool-result-cache.ts";
import type { RunAgentLoopConfig, RunAgentLoopContext } from "../agent-loop.ts";

/** Build (or rebuild after a mid-run refresh) the tool registry. */
export function createToolRegistry(
	context: RunAgentLoopContext,
	config: RunAgentLoopConfig,
	cache: ToolResultCache,
	tools: Tool[],
	previous?: ToolRegistry,
): ToolRegistry {
	const next = new ToolRegistry({
		cwd: context.cwd ?? config.cwd,
		allowedPaths: config.allowedPaths,
		allowAllPaths: config.allowAllPaths,
		signal: config.signal,
		onQuestionRequest: config.onQuestionRequest,
		cache,
		retainToolOutput: config.retainToolOutput,
		maxResultChars: config.truncation?.toolResultMaxChars,
	});
	next.registerMany(tools);
	if (previous) next.inheritDiscovery(previous);
	return next;
}
