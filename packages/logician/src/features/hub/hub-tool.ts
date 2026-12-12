// ── hub tool ─────────────────────────────────────────────────────────────────
// Unified process + subagent coordination surface. Named processes: start, ps,
// logs, stop, restart, send, wait, describe. When a shared HubMessageBus is
// available (subagent coordination), the same tool also handles peer messaging:
// send/wait to peers, plus jobs and inbox. Each 'op' has different parameters
// — see op-specific docs.
//
// Disambiguation: 'send' and 'wait' route by their targeting parameter.
//   send: name (process stdin) vs to (peer agent, "*" broadcasts)
//   wait: name (process condition) vs handles (peer agent ids)
// Providing both, or neither, is an error.

import type { Tool, ToolContext, ToolResult } from "../../engine/index.ts";
import type { HubMessageBus } from "../delegation/hub.ts";
import { createHubContract } from "./hub-contract.ts";
import type {
	HubLogResult,
	HubProcessManager,
	HubProcessSpec,
	HubProcessState,
} from "./process-manager.ts";

export interface HubToolDeps {
	manager?: HubProcessManager;
	/** When set, peer coordination ops (send/wait to peers, jobs, inbox) work. */
	bus?: HubMessageBus;
	/** This agent's id on the message bus (needed for peer send/inbox). */
	agentId?: string;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function formatState(state: HubProcessState): string {
	const dur = state.startTime
		? ` (${((Date.now() - state.startTime) / 1000).toFixed(1)}s)`
		: "";
	const exit = state.exitCode !== null ? ` exit:${state.exitCode}` : "";
	const sig = state.signal ? ` sig:${state.signal}` : "";
	const restart =
		state.restartCount > 0 ? ` restarts:${state.restartCount}` : "";
	return `- [${state.name}] ${state.status}${exit}${sig}${restart}${dur} | PID: ${state.pid ?? "none"}`;
}

function formatMessage(m: {
	from: string;
	body: string;
	meta?: unknown;
}): string {
	return `[${m.from}] ${m.body}${
		m.meta !== undefined ? ` (meta: ${JSON.stringify(m.meta)})` : ""
	}`;
}

// ── Tool ─────────────────────────────────────────────────────────────────────

export function createHubTool(deps: HubToolDeps): Tool {
	const { bus, agentId } = deps;
	const contract = createHubContract({
		processes: deps.manager !== undefined,
		peers: bus !== undefined,
	});
	const manager = () => {
		if (!deps.manager)
			throw new Error("Named process operations are unavailable");
		return deps.manager;
	};

	const tool: Tool = {
		name: "hub",
		label: "Hub",
		...contract.definition,
		readOnly: false,
		executionMode: "sequential",

		execute: async (
			args: Record<string, unknown>,
			ctx: ToolContext,
		): Promise<string | ToolResult> => {
			const op = String(args.op);
			const denial = contract.denial(args);
			if (denial) return { content: denial, isError: true };

			switch (op) {
				case "start": {
					const appName = String(args.application ?? "");
					const name = String(args.name ?? "");
					if (!appName) return "Error: application is required for start.";
					if (!name) return "Error: name is required for start.";

					const rawReady = args.ready;
					const readySpec =
						typeof rawReady === "string" && rawReady.trim()
							? JSON.parse(rawReady)
							: undefined;

					const rawEnv = args.env;
					const envMap: Record<string, string> | undefined =
						typeof rawEnv === "string" && rawEnv.trim()
							? JSON.parse(rawEnv)
							: undefined;

					const spec: HubProcessSpec = {
						name,
						application: appName,
						args: Array.isArray(args.args)
							? (args.args as string[])
							: undefined,
						cwd: typeof args.cwd === "string" ? args.cwd : undefined,
						env: envMap,
						pty: args.pty as boolean | undefined,
						ready: readySpec,
						restart: (args.restart as "no" | "on-failure" | "always") ?? "no",
						persist: args.persist as boolean | undefined,
						detached: args.detached as boolean | undefined,
					};

					try {
						const state = await manager().start(spec, {
							signal: ctx.signal,
						});
						if (state.status === "failed")
							return {
								content: `Failed to start process "${name}".`,
								isError: true,
							};
						return `Started process "${name}" (PID: ${
							state.pid ?? "none"
						}, status: ${state.status}).`;
					} catch (err) {
						return {
							content: `Error starting "${name}": ${err instanceof Error ? err.message : String(err)}`,
							isError: true,
						};
					}
				}

				case "ps": {
					const states = manager().ps();
					if (states.length === 0) {
						return "(No managed processes.)";
					}
					return (
						`Managed processes (${states.length}):\n\n` +
						states.map(formatState).join("\n")
					);
				}

				case "describe": {
					const name = String(args.name ?? "");
					if (!name) return "Error: name is required for describe.";
					const state = manager().describe(name);
					if (!state) return `Process "${name}" not found.`;
					const specStr = JSON.stringify(state.spec, null, 2);
					return (
						`Process: ${state.name}\n` +
						`Status: ${state.status}\n` +
						`PID: ${state.pid ?? "none"}\n` +
						`Restarts: ${state.restartCount}\n` +
						`Spec:\n${specStr}`
					);
				}

				case "logs": {
					const name = String(args.name ?? "");
					if (!name) return "Error: name is required for logs.";
					const cursor = Number(args.cursor) || 0;
					const lines = Number(args.lines) || 100;
					const result: HubLogResult | null = manager().logs(name, {
						cursor,
						lines,
						follow: Boolean(args.follow),
					});
					if (!result) return `Process "${name}" not found.`;
					const output = result.lines.join("\n");
					const notice = result.logError
						? `Log capture failed: ${result.logError}\n`
						: result.truncated
							? `Recent output truncated (${result.droppedLines} lines dropped). Log: ${result.logPath}\n`
							: "";
					return `[${result.lines.length} lines, cursor: ${
						result.cursor
					}/${result.totalLines}${result.partial ? ", partial final line" : ""}]\n${notice}${output}`;
				}

				case "stop": {
					const name = String(args.name ?? "");
					if (!name) return "Error: name is required for stop.";
					const res = await manager().stop(name);
					return res.message;
				}

				case "restart": {
					const name = String(args.name ?? "");
					if (!name) return "Error: name is required for restart.";
					const state = await manager().restart(name);
					return `Restarted "${name}" (PID: ${
						state.pid ?? "none"
					}, status: ${state.status}).`;
				}

				case "send": {
					const name = String(args.name ?? "");
					const to = typeof args.to === "string" ? args.to : "";
					const hasName = name.length > 0;
					const hasTo = to.length > 0;
					if (hasName && hasTo) {
						return "Error: send requires either 'name' (process) or 'to' (peer agent), not both.";
					}
					if (hasName) {
						// Process stdin.
						const input =
							typeof args.input === "string" ? args.input : undefined;
						const keys = Array.isArray(args.keys)
							? (args.keys as string[])
							: undefined;
						const signal =
							typeof args.signal === "string" ? args.signal : undefined;
						const res = manager().send(name, input ?? "", {
							keys,
							enter: true,
							signal,
						});
						return res.message;
					}
					if (hasTo) {
						// Peer message.
						if (!bus) {
							return "Error: peer send (to) requires subagent coordination.";
						}
						if (!agentId) {
							return "Error: peer send requires this agent's id on the bus.";
						}
						const body = typeof args.body === "string" ? args.body : "";
						if (!body) {
							return "Error: peer send requires a 'body'.";
						}
						const meta =
							typeof args.meta === "object" &&
							args.meta !== null &&
							!Array.isArray(args.meta)
								? (args.meta as Record<string, unknown>)
								: undefined;
						bus.send(agentId, to, body, meta);
						return `Message sent to ${to}.`;
					}
					return "Error: send requires either 'name' (process) or 'to' (peer agent, or '*' to broadcast).";
				}

				case "wait": {
					const name = String(args.name ?? "");
					const rawHandles = args.handles;
					const handles =
						typeof rawHandles === "object" && Array.isArray(rawHandles)
							? rawHandles
							: undefined;
					const hasName = name.length > 0;
					const hasHandles = handles !== undefined && handles.length > 0;
					if (hasName && hasHandles) {
						return "Error: wait requires either 'name' (process) or 'handles' (peer agents), not both.";
					}
					if (hasName) {
						// Process condition wait.
						const forWhat = (args.for as "ready" | "exit") ?? "ready";
						const pattern =
							typeof args.pattern === "string" ? args.pattern : undefined;
						const timeout = Number(args.timeout) || 60;
						const res = await manager().wait(name, {
							for: forWhat,
							signal: ctx.signal,
							pattern,
							timeout,
						});
						return res.success
							? res.message
							: { content: res.message, isError: true };
					}
					if (hasHandles) {
						// Peer message wait.
						if (!bus) {
							return "Error: peer wait (handles) requires subagent coordination.";
						}
						if (!agentId) {
							return "Error: peer wait requires this agent's id on the bus.";
						}
						const timeoutMs =
							typeof args.timeout_ms === "number" && args.timeout_ms > 0
								? args.timeout_ms
								: 30_000;
						let messages: Awaited<ReturnType<HubMessageBus["wait"]>>;
						try {
							messages = await bus.wait(handles, timeoutMs, {
								recipient: agentId,
								signal: ctx.signal,
							});
						} catch (error) {
							if (ctx.signal?.aborted)
								return { content: "Peer wait aborted.", isError: true };
							throw error;
						}
						if (messages.length === 0) {
							return `No messages received from ${handles.join(
								", ",
							)} within ${timeoutMs}ms.`;
						}
						const lines = messages.map(formatMessage);
						return `Received ${messages.length} message(s):\n${lines.join("\n")}`;
					}
					return "Error: wait requires either 'name' (process) or 'handles' (peer agents).";
				}

				case "jobs": {
					if (!bus) {
						return "Error: 'jobs' requires subagent coordination.";
					}
					const jobs = bus.jobs();
					if (jobs.length === 0) {
						return "No active subagents.";
					}
					const lines = jobs.map(
						j =>
							`  ${j.id} (${j.agent}) [${j.status}] task=${
								j.task
							}${j.taskIndex !== undefined ? ` index=${j.taskIndex}` : ""}`,
					);
					return `Active subagents (${jobs.length}):\n${lines.join("\n")}`;
				}

				case "inbox": {
					if (!bus) {
						return "Error: 'inbox' requires subagent coordination.";
					}
					if (!agentId) {
						return "Error: 'inbox' requires this agent's id on the bus.";
					}
					const messages = bus.inbox(agentId);
					if (messages.length === 0) {
						return "No messages in inbox.";
					}
					const lines = messages.map(formatMessage);
					return `Inbox (${messages.length} message(s)):\n${lines.join("\n")}`;
				}

				default:
					return `Error: Unknown op "${op}". Supported: ${contract.operations.join(", ")}.`;
			}
		},
	};
	return tool;
}
