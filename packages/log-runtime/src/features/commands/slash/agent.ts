// ── Slash commands: agent control & subagents ────────────────────────────────

import {
	cmd,
	type SlashCommandContext,
	type SlashCommandDef,
} from "./types.ts";

export function createAgentCommands(
	ctx: SlashCommandContext,
): SlashCommandDef[] {
	const { localHandlers } = ctx;
	return [
		cmd("/status", "Show runtime state snapshot", "state", false, {
			category: "agent",
		}),
		cmd("/steer-now", "Process queued steering immediately", "bridge", false, {
			category: "agent",
			examples: ["/steer-now"],
		}),
		cmd(
			"/queue",
			"Open the interactive message queue manager",
			"local",
			false,
			{ category: "agent", examples: ["/queue"] },
			() => {
				localHandlers.openQueueManager?.("");
				return undefined;
			},
		),
		cmd("/queue-drop", "Remove one queued message by number", "bridge", true, {
			category: "agent",
			argHint: "<number>",
			examples: ["/queue-drop 2"],
		}),
		cmd("/queue-clear", "Remove all queued messages", "bridge", false, {
			category: "agent",
		}),
		cmd("/reload", "Reload config and agents", "bridge", false, {
			category: "agent",
		}),
		cmd(
			"/spawn",
			"Spawn a subagent to run a task autonomously",
			"local",
			true,
			{
				category: "agent",
				argHint: "<task description>",
				examples: ["/spawn Review auth changes and run tests", "/spawn"],
			},
			args => {
				const task =
					args.trim() || "Investigate the codebase and report findings";
				localHandlers.spawnAgentDirectly?.(task);
				return undefined;
			},
		),
		cmd(
			"/spawn-test",
			"Spawn 2 fixed sample tasks via spawn_agents to test rendering",
			"local",
			false,
			{
				category: "agent",
				examples: ["/spawn-test"],
			},
			() => {
				const prompt = `Call spawn_agents once with exactly these two tasks, then report their results:

- Task 0: agent="explorer" — task="List the files in the current directory"
- Task 1: agent="general" — task="Say hello and explain what spawn_agents is in one sentence"`;
				localHandlers.sendSpawnPrompt?.(prompt);
				return undefined;
			},
		),
	];
}
