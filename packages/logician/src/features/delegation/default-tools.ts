import type {
	AgentConfig,
	AgentEvent,
	LLMBackend,
	Tool,
} from "../../engine/index.ts";
import type { AgentDefinition } from "./agent-catalog.ts";
import { createSubagentConcurrencyLimiter } from "./concurrency-limiter.ts";
import {
	createSpawnAgentsTool,
	createSpawnAgentTool,
	type SpawnAgentDeps,
} from "./definitions.ts";

export interface SubagentToolDeps {
	config: () => AgentConfig;
	backend: LLMBackend;
	cwd: string;
	agents: () => AgentDefinition[];
	emit: (event: AgentEvent) => void;
	/** Max concurrent subagent executions (default: 4). */
	maxParallelAgents?: number;
}

/** Compose delegation tools with one shared concurrency limiter. */
export function getBuiltInSubagentTools(deps: SubagentToolDeps): Tool[] {
	const spawnDeps: SpawnAgentDeps = {
		config: deps.config,
		backend: deps.backend,
		cwd: deps.cwd,
		agents: deps.agents,
		emit: deps.emit,
		defaultMaxIterations: deps.config().maxIterations || 30,
		concurrencyLimiter: createSubagentConcurrencyLimiter(
			deps.maxParallelAgents,
		),
	};
	return [createSpawnAgentTool(spawnDeps), createSpawnAgentsTool(spawnDeps)];
}
