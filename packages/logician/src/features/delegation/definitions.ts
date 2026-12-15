// ── Subagents ────────────────────────────────────────────────────────────────
// spawn_agent tool: run a task in a child session harness with its own context
// window and a scoped tool set, returning only the child's final message to
// the parent. This is the main context-economy lever — explorations and
// reviews burn the child's window, not the parent's.
//
// Agent definitions are markdown files with YAML frontmatter (mirroring
// skills): name, description, optional tools allowlist, model, max-turns. The
// body becomes the child's system prompt. Two built-in agents always exist:
// "general" (all parent tools) and "explorer" (read-only tools).

import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AgentConfig,
	type AgentEvent,
	DEFAULT_TRUNCATION,
	type LLMBackend,
	type Tool,
	type ToolResult,
} from "../../engine/index.ts";
import { AgentOutputRegistry } from "../../resources/agent-registry.ts";
import { DetachedProcessScope } from "../../utilities/process-scope.ts";
import { createHubTool } from "../hub/hub-tool.ts";
import { HubProcessManager } from "../hub/process-manager.ts";
import type { AgentDefinition } from "./agent-catalog.ts";
import {
	createSubagentConcurrencyLimiter,
	type SubagentConcurrencyLimiter,
} from "./concurrency-limiter.ts";

export {
	type AgentDefinition,
	BUILTIN_AGENTS,
	loadAgentDefinitions,
} from "./agent-catalog.ts";
export {
	createSubagentConcurrencyLimiter,
	type SubagentConcurrencyLimiter,
} from "./concurrency-limiter.ts";

import { createDelegatedConfig } from "./configuration.ts";
import { createHubMessageBus, type HubMessageBus } from "./hub.ts";
import {
	budgetFromArgs,
	contractFromArgs,
	DELEGATION_CONTRACT_PROPERTIES,
	runDelegatedAgent,
	type SpawnAgentsTask,
} from "./runtime.ts";

// ── Agent definitions ────────────────────────────────────────────────────────

// ── spawn_agent tool ─────────────────────────────────────────────────────────

export interface SpawnAgentDeps {
	/** Parent config snapshot provider (read at spawn time, not build time). */
	config: () => AgentConfig;
	backend: LLMBackend;
	cwd?: string;
	/** Available agent definitions (read at spawn time). */
	agents: () => AgentDefinition[];
	/** Receives child events wrapped as subagent_* on the parent stream. */
	emit: (event: AgentEvent) => void;
	/** Cap on the child's loop iterations when the definition sets none. */
	defaultMaxIterations?: number;
	/** Session-local concurrency limiter shared by both subagent tools. */
	concurrencyLimiter?: SubagentConcurrencyLimiter;
	/** Shared message bus for peer-to-peer subagent coordination. */
	hub?: HubMessageBus;
}

// ── Session-local concurrency limiter ───────────────────────────────────────

interface SpawnCtx {
	signal?: AbortSignal;
	onUpdate?: (delta: string) => void;
	/** Position within a spawn_agents batch, if run as part of one. */
	taskIndex?: number;
}

function limiterFor(deps: SpawnAgentDeps): SubagentConcurrencyLimiter {
	if (!deps.concurrencyLimiter)
		deps.concurrencyLimiter = createSubagentConcurrencyLimiter(undefined);
	return deps.concurrencyLimiter;
}

async function _runSpawn(
	args: Record<string, unknown>,
	ctx: SpawnCtx,
	deps: SpawnAgentDeps,
): Promise<string | ToolResult> {
	const task = typeof args.task === "string" ? args.task : "";
	const agentName =
		typeof args.agent === "string" && args.agent ? args.agent : "general";
	const def = deps.agents().find(a => a.name === agentName);
	if (!def) {
		const names = deps
			.agents()
			.map(a => a.name)
			.join(", ");
		return `Error: Unknown agent "${agentName}". Available: ${names}`;
	}

	const agentId = `agent_${randomUUID()}`;
	const parent = deps.config();
	deps.emit({
		type: "subagent_start",
		agentId,
		agent: def.name,
		task,
		taskIndex: ctx.taskIndex,
	});

	// Register with the hub so parent and sibling agents can coordinate.
	if (deps.hub) {
		deps.hub.register(agentId, {
			id: agentId,
			agent: def.name,
			task,
			status: "running",
			taskIndex: ctx.taskIndex,
		});
	}

	// Child tools: resolve the allowlist, then collapse any inherited process
	// hub plus peer coordination into a single `hub` tool. A child keeps exactly
	// one `hub` — process ops, plus peer ops when a message bus is wired in.
	const resolvedTools = resolveChildTools(def, parent.tools ?? []);
	const childCanUseProcesses = resolvedTools.some(t => t.name === "hub");
	const childHasHub = childCanUseProcesses || deps.hub !== undefined;
	const processScope = new DetachedProcessScope();
	const processManager = childCanUseProcesses
		? new HubProcessManager({
				stateDir: mkdtempSync(join(tmpdir(), "logician-hub-agent-")),
			})
		: undefined;
	const childTools = childHasHub
		? resolvedTools
				.filter(t => t.name !== "hub")
				.concat([
					createHubTool({
						manager: processManager,
						bus: deps.hub,
						agentId,
					}),
				])
		: resolvedTools;

	// Accumulates text_delta chunks below into the full output so far — every
	// onUpdate producer sends a cumulative snapshot, not a delta, so this
	// keeps the contract consistent for transcript.ts's consumer.
	let accumulatedText = "";

	// Children own their prompt, scoped tools, and event projection. Provider,
	// permission, and hook policies below remain inherited from the parent.
	const childConfig = createDelegatedConfig(parent, {
		model: def.model || parent.model,
		cwd: deps.cwd ?? parent.cwd,
		systemPrompt: def.prompt,
		tools: childTools,
		onEvent: event => {
			if (event.type === "text_delta") {
				accumulatedText += event.delta;
				ctx.onUpdate?.(accumulatedText);
			}
			deps.emit({
				type: "subagent_event",
				agentId,
				event,
				taskIndex: ctx.taskIndex,
			});
		},
	});

	const backend = def.model ? deps.backend.withModel(def.model) : deps.backend;

	try {
		let run: Awaited<ReturnType<typeof runDelegatedAgent>>;
		try {
			run = await processScope.run(() =>
				runDelegatedAgent({
					task,
					config: childConfig,
					backend,
					tools: childConfig.tools ?? [],
					maxIterations: def.maxIterations ?? deps.defaultMaxIterations ?? 15,
					signal: ctx.signal,
					contract: contractFromArgs(args),
					budget: budgetFromArgs(args, {
						timeoutMs: def.maxExecutionTimeMs,
						maxToolCalls: def.maxToolCalls,
						toolLimits: def.toolLimits,
					}),
					onEvent: event => childConfig.onEvent?.(event),
				}),
			);
		} finally {
			processScope.close();
			await processManager?.close();
		}
		const result = truncateResult(
			run.content,
			parent.truncation?.subagentResultMaxChars ??
				DEFAULT_TRUNCATION.subagentResultMaxChars,
		);
		deps.emit({
			type: "subagent_end",
			agentId,
			agent: def.name,
			result,
			turns: run.turns,
			isError: run.status !== "completed",
			taskIndex: ctx.taskIndex,
		});
		// Store in agent:// registry for internal URL access.
		AgentOutputRegistry.instance().store({
			agentId,
			agent: def.name,
			content: result,
			status: run.status,
			details: {
				metrics: {
					turns: run.turns,
					durationMs: run.durationMs,
					toolCalls: run.toolCalls,
					toolCallsByName: run.toolCallsByName,
					validationAttempts: run.validationAttempts,
				},
				acceptance: run.acceptance,
			},
			timestamp: Date.now(),
		});

		if (deps.hub) {
			deps.hub.complete(
				agentId,
				run.status === "completed" ? "completed" : "failed",
				result,
			);
		}
		return {
			content: result,
			isError: run.status !== "completed",
			details: {
				agent: def.name,
				agentId,
				status: run.status,
				metrics: {
					turns: run.turns,
					durationMs: run.durationMs,
					toolCalls: run.toolCalls,
					toolCallsByName: run.toolCallsByName,
					validationAttempts: run.validationAttempts,
				},
				acceptance: run.acceptance,
			},
		};
	} catch (err: unknown) {
		const message = `Error: subagent failed: ${(err as Error).message}`;
		deps.emit({
			type: "subagent_end",
			agentId,
			agent: def.name,
			result: message,
			isError: true,
			taskIndex: ctx.taskIndex,
		});
		AgentOutputRegistry.instance().store({
			agentId,
			agent: def.name,
			content: message,
			status: "failed",
			details: { error: (err as Error).message },
			timestamp: Date.now(),
		});

		if (deps.hub) {
			deps.hub.complete(agentId, "failed", message);
		}
		return { content: message, isError: true };
	}
}

/** Resolve the child tool set: allowlist (or all), never subagent spawners. */
function resolveChildTools(def: AgentDefinition, parentTools: Tool[]): Tool[] {
	const base = parentTools.filter(
		t => t.name !== "spawn_agent" && t.name !== "spawn_agents",
	);
	if (!def.tools?.length) return base;
	if (def.tools.includes("__read_only__")) {
		return base.filter(t => t.readOnly === true);
	}
	const allowed = new Set(def.tools);
	return base.filter(t => allowed.has(t.name));
}

export function createSpawnAgentTool(deps: SpawnAgentDeps): Tool {
	return {
		name: "spawn_agent",
		deferred: true,
		description:
			"Delegate a self-contained task to a subagent with its own context " +
			"window. The subagent works autonomously and returns only its final " +
			"report — use it for explorations, reviews, or subtasks whose " +
			"intermediate output would waste your context. The task prompt must " +
			"be fully self-contained (the subagent sees none of this " +
			"conversation). Agents: " +
			deps
				.agents()
				.map(a => `${a.name} (${a.description})`)
				.join("; "),
		parameters: {
			type: "object",
			properties: {
				task: {
					type: "string",
					description:
						"Complete, self-contained task prompt, including every needed " +
						"path/constraint and what the final report must contain.",
				},
				agent: {
					type: "string",
					description:
						"Agent definition to use (default: general). Use explorer for " +
						"read-only research.",
				},
				...DELEGATION_CONTRACT_PROPERTIES,
			},
			required: ["task"],
		},
		execute: async (args, ctx) => {
			// Fast path: validation before any queuing.
			const task = typeof args.task === "string" ? args.task : "";
			if (!task.trim()) return "Error: spawn_agent requires a task.";
			const agentName =
				typeof args.agent === "string" && args.agent ? args.agent : "general";
			const def = deps.agents().find(a => a.name === agentName);
			if (!def) {
				const names = deps
					.agents()
					.map(a => a.name)
					.join(", ");
				return `Error: Unknown agent "${agentName}". Available: ${names}`;
			}

			return limiterFor(deps).run(
				() =>
					_runSpawn(args, { signal: ctx.signal, onUpdate: ctx.onUpdate }, deps),
				ctx.signal,
			);
		},
	};
}

function truncateResult(text: string, maxChars: number): string {
	return text.length > maxChars
		? `${text.slice(0, maxChars)}\n… [subagent report truncated]`
		: text;
}

// ── spawn_agents tool ────────────────────────────────────────────────────────
// Spawns multiple subagents concurrently, bounded by maxParallelAgents.

export function createSpawnAgentsTool(deps: SpawnAgentDeps): Tool {
	return {
		name: "spawn_agents",
		deferred: true,
		description:
			"Spawn multiple subagents concurrently, bounded by maxParallelAgents. " +
			"Returns results in the same order as the input tasks. " +
			"Agents: " +
			deps
				.agents()
				.map(a => `${a.name} (${a.description})`)
				.join("; "),
		parameters: {
			type: "object",
			properties: {
				tasks: {
					type: "array",
					minItems: 2,
					items: {
						type: "object",
						properties: {
							task: {
								type: "string",
								description: "Complete, self-contained task prompt.",
							},
							agent: {
								type: "string",
								description: "Agent definition to use (default: general).",
							},
							expected_output: {
								type: "string",
								description:
									"Concrete shape and contents required in the final result.",
							},
							success_criteria: {
								type: "array",
								items: { type: "string" },
								description:
									"Criteria the subagent must explicitly satisfy with evidence.",
							},
							max_validation_retries: {
								type: "integer",
								minimum: 0,
								maximum: 5,
								description:
									"Correction attempts after contract validation fails (default: 2).",
							},
							timeout_ms: {
								type: "integer",
								minimum: 1000,
								description:
									"Whole-task deadline including tools and validation retries.",
							},
							max_tool_calls: {
								type: "integer",
								minimum: 1,
								description:
									"Maximum total tool calls allowed for this delegated task.",
							},
						},
						required: ["task"],
					},
					description: "Array of tasks to execute concurrently.",
				},
			},
			required: ["tasks"],
		},
		execute: async (args, ctx) => {
			const rawTasks = args.tasks;
			if (!Array.isArray(rawTasks) || rawTasks.length < 2) {
				return "Error: spawn_agents requires at least two tasks.";
			}

			// Validate all tasks first.
			const agents = deps.agents();
			const parsedTasks: SpawnAgentsTask[] = [];
			for (let i = 0; i < rawTasks.length; i++) {
				const raw = rawTasks[i];
				if (
					typeof raw !== "object" ||
					raw === null ||
					typeof raw.task !== "string" ||
					!raw.task.trim()
				) {
					return `Error: tasks[${i}] is invalid. Each task must have a non-empty 'task' string.`;
				}
				const agentName =
					typeof raw.agent === "string" && raw.agent ? raw.agent : "general";
				if (!agents.find(a => a.name === agentName)) {
					const names = agents.map(a => a.name).join(", ");
					return `Error: tasks[${i}] uses unknown agent "${agentName}". Available: ${names}`;
				}
				parsedTasks.push({
					task: raw.task,
					agent: agentName,
					expected_output: raw.expected_output,
					success_criteria: raw.success_criteria,
					max_validation_retries: raw.max_validation_retries,
					timeout_ms: raw.timeout_ms,
					max_tool_calls: raw.max_tool_calls,
				});
			}

			// Build per-task spawn args for _runSpawn.
			const taskArgs: Array<{
				spawnArgs: Record<string, unknown>;
				taskIndex: number;
				task: SpawnAgentsTask;
			}> = parsedTasks.map((task, i) => ({
				spawnArgs: {
					task: task.task,
					agent: task.agent,
					expected_output: task.expected_output,
					success_criteria: task.success_criteria,
					max_validation_retries: task.max_validation_retries,
					timeout_ms: task.timeout_ms,
					max_tool_calls: task.max_tool_calls,
				},
				taskIndex: i,
				task,
			}));

			// Create a session-local hub for inter-subagent coordination.
			// Use an existing hub from deps if provided (for testability),
			// otherwise create a new one.
			const hub = deps.hub ?? createHubMessageBus();
			const childDeps: SpawnAgentDeps = { ...deps, hub };

			// Execute through the limiter owned by this runtime/session.
			const results: Array<{
				index: number;
				result: string | ToolResult;
				isError: boolean;
			}> = [];

			const runOne = async (item: (typeof taskArgs)[number]) => {
				try {
					const result = await limiterFor(childDeps).run(
						() =>
							_runSpawn(
								item.spawnArgs,
								{
									signal: ctx.signal,
									taskIndex: item.taskIndex,
								},
								childDeps,
							),
						ctx.signal,
					);
					const isError = typeof result !== "string" && result.isError === true;
					results.push({
						index: item.taskIndex,
						result,
						isError,
					});
				} catch (error) {
					// Failed before _runSpawn could emit its own subagent_end (e.g.
					// the concurrency limiter's queue was aborted) — emit one here
					// so the TUI's per-task status doesn't hang on "running".
					deps.emit({
						type: "subagent_end",
						agentId: `agent_task${item.taskIndex}_failed`,
						agent: item.task.agent || "general",
						result: `Error: ${error instanceof Error ? error.message : String(error)}`,
						isError: true,
						taskIndex: item.taskIndex,
					});
					results.push({
						index: item.taskIndex,
						result: `Error: ${error instanceof Error ? error.message : String(error)}`,
						isError: true,
					});
				}
			};

			// Launch all tasks; the session-local limiter enforces the cap.
			await Promise.all(taskArgs.map(runOne));

			// Sort results by original index and return.
			results.sort((a, b) => a.index - b.index);
			const toolResults = results.map(r => {
				if (typeof r.result === "string") {
					return {
						index: r.index,
						content: r.result,
						isError: r.isError,
					};
				}
				const tr = r.result as ToolResult;
				return {
					index: r.index,
					content: tr.content,
					isError: tr.isError,
					details: tr.details,
				};
			});
			const content = toolResults
				.map(result => {
					const task = parsedTasks[result.index];
					const agent = task?.agent || "general";
					const status = result.isError ? "failed" : "completed";
					const report = result.content.trim() || "(No final report returned.)";
					return [
						`## Subagent ${result.index + 1}: ${agent} (${status})`,
						report,
					].join("\n");
				})
				.join("\n\n");
			return {
				content,
				details: {
					results: toolResults,
					total: results.length,
					completed: results.filter(r => !r.isError).length,
					failed: results.filter(r => r.isError).length,
				},
			};
		},
	};
}
