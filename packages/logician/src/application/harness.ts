import { AgentRuntime } from "./agent-runtime.ts";
import type { RuntimeClient } from "./client.ts";
import type { AgentBridgeOptions, RuntimeDependencies } from "./types.ts";

/** Construct the shared coding harness used by terminal, headless, and embedded clients. */
export function createAgent(
	options: AgentBridgeOptions,
	dependencies?: RuntimeDependencies,
): RuntimeClient {
	return new AgentRuntime(options, dependencies);
}
