import { executionCommand } from "../../../features/commands/index.ts";
import { handleSettingsCommand } from "./settings-command.ts";
// ── Local slash-command registry ───────────────────────────────────────────

import {
	saveConfigField,
	saveConfigNestedField,
} from "../../../configuration/index.ts";
import type { SlashCommandsCtx } from "./context.ts";

export function createLocalHandlers(
	ctx: SlashCommandsCtx,
): Record<
	string,
	(args: string) => string | undefined | Promise<string | undefined>
> {
	const setStatusPhase = (phase: string) => {
		ctx.statusPanel.update({ phase });
	};

	return {
		hooks: async (args: string) => {
			const {
				hooksCommand,
				inspectHooks,
				testSelectedHook,
				toggleSelectedHook,
			} = await import("../../../features/hooks/commands.ts");
			const { splitPluginArgs } = await import(
				"../../../adapters/claude-code/runtime.ts"
			);
			try {
				const parts = splitPluginArgs(args);
				const cwd = process.cwd();
				if (!parts.length || parts[0] === "manage") {
					const { openHookManager } = await import(
						"../../overlays/hook-manager.ts"
					);
					const report = await inspectHooks(cwd);
					openHookManager(ctx.tui, report.hooks, report.diagnostics.length, {
						toggle: toggleSelectedHook,
						test: (hook, file) => testSelectedHook(hook, file, cwd),
					});
					return undefined;
				}
				return await hooksCommand(parts, cwd);
			} catch (error) {
				return error instanceof Error ? error.message : String(error);
			}
		},
		setThinking: (level: unknown) => {
			const lvl = typeof level === "string" ? level : String(level);
			ctx.applyThinkingLevel(lvl);
			setStatusPhase("ready");
		},
		setInferenceMode: (mode: unknown) => {
			const m = typeof mode === "string" ? mode : String(mode);
			ctx.setInferenceMode(m);
			setStatusPhase("ready");
		},
		setThinkingMode: (mode: unknown) => {
			const m = typeof mode === "string" ? mode : String(mode);
			ctx.thinkingDisplayMode = m as typeof ctx.thinkingDisplayMode;
			ctx.transcript.setThinkingDisplayMode(
				m as "collapsed" | "summary" | "expanded",
			);
			setStatusPhase("ready");
		},
		cycleThinking: () => {
			ctx.transcript.cycleThinkingDisplayMode();
			setStatusPhase("ready");
		},
		clear: () => {
			ctx.transcript.clear();
			setStatusPhase("ready");
		},
		version: () => "Logician 0.2.0 (TypeScript runtime)",
		settings: raw => handleSettingsCommand(ctx, raw),
		getContext: () => {
			return ctx.bridge.getContext();
		},
		sessions: async (raw: unknown) => {
			const args =
				typeof raw === "string" ? raw.trim() : String(raw ?? "").trim();
			if (args.toLowerCase() !== "clean") {
				ctx.openSessionManager();
				return;
			}
			const currentSessionId =
				ctx.currentSessionId || ctx.sessionService.getCurrentSessionId();
			const olderSessions = ctx.sessionService
				.listSessions()
				.filter(session => session.id !== currentSessionId);
			let removedSessions = 0;
			for (const session of olderSessions) {
				if (ctx.sessionService.deleteSession(session.id)) removedSessions++;
			}
			if (!removedSessions) {
				return "No older sessions to remove from this folder.";
			}
			return `Removed ${removedSessions} older sessions from this folder.`;
		},
		newSession: () => {
			ctx._autoSaveTurn();
			ctx.currentSessionId = ctx.sessionService.createSession("New Session");
			ctx.bridge.useConversationSession(
				ctx.currentSessionId,
				ctx.sessionService.getRawSession(ctx.currentSessionId) ?? undefined,
			);
			ctx.transcript.clear();
			ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
			ctx.statusPanel.update({ sessionTitle: "New Session" });
			setStatusPhase("ready");
		},
		saveSession: () => {
			ctx._autoSaveTurn();
			ctx.statusPanel.update({
				phase: "saved",
			});
			ctx.transcript.addSystemMessage("Session saved.");
			ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
			ctx.tui.requestRender();
		},
		renameSession: (title: unknown) => {
			if (!ctx.currentSessionId) return;
			const newTitle = typeof title === "string" ? title : String(title || "");
			if (!newTitle.trim()) return;
			ctx.sessionService.renameSession(ctx.currentSessionId, newTitle.trim());

			ctx.statusPanel.update({ sessionTitle: newTitle.trim() });
			setStatusPhase("ready");
		},
		setPermissionMode: (mode: unknown) => {
			const selected = String(mode) as
				| "acceptAll"
				| "acceptEdits"
				| "ask"
				| "plan";
			if (selected === "plan") {
				ctx.setPlanMode(true);
			} else {
				ctx.normalPermissionMode = selected;
				if (ctx.workflowMode === "act") ctx.bridge.setPermissionMode(selected);
			}
			setStatusPhase("ready");
		},
		getPermissionMode: () => ctx.bridge.getPermissionMode(),
		togglePlanMode: () => {
			const next = ctx.togglePlanMode();
			return next === "plan"
				? "Plan mode ON — plan read-only, then pause for approval before execution."
				: "Act mode ON — execute directly without a required planning phase.";
		},
		rewind: () => {
			const restored = ctx.bridge.rewind();
			if (restored === null) return "Nothing to rewind.";
			return (
				`Rewound to checkpoint: ${restored.messages} message(s) in ` +
				`context, ${restored.filesRestored} file(s) restored.`
			);
		},
		fork: () => {
			const id = ctx.bridge.fork();
			if (!id) return "Fork unavailable.";
			setStatusPhase("ready");
			return `Forked conversation: branch ${id}. Use /branch-summary to merge or /discard-branch to abandon.`;
		},
		branchSummary: async () => {
			const summary = await ctx.bridge.branchSummary();
			setStatusPhase("ready");
			if (summary === null)
				return "No active branch (or nothing to summarize).";
			return `Branch merged. Summary: ${summary}`;
		},
		discardBranch: () => {
			const discarded = ctx.bridge.discardBranch();
			setStatusPhase("ready");
			return discarded
				? "Branch discarded — conversation restored to fork point."
				: "No active branch to discard.";
		},
		toggleRtkProxy: () => {
			const current = ctx.bridge.getConfig()?.rtkProxyEnabled ?? false;
			const next = !current;
			ctx.bridge.updateSettings({ rtkProxyEnabled: next });
			saveConfigField("rtkProxyEnabled", next);
			ctx.statusPanel.update({ rtkProxyEnabled: next });
			return next ? "RTK proxy enabled" : "RTK proxy disabled";
		},
		toggleLegroom: () => {
			const current = ctx.bridge.getConfig()?.legroomEnabled ?? false;
			const next = !current;
			ctx.bridge.updateSettings({ legroomEnabled: next });
			saveConfigNestedField("legroom", "mode", next ? "sdk" : "off");
			ctx.statusPanel.update({ legroomEnabled: next });
			return next ? "Legroom enabled" : "Legroom disabled";
		},
		openModelSelector: () => {
			ctx.openModelSelector();
		},
		openQueueManager: () => {
			ctx.openQueueManager();
		},
		openSessionManager: () => {
			ctx.openSessionManager();
		},
		cycleSandboxMode: () => {
			const mode = ctx.bridge.cycleSandboxMode();
			ctx.statusPanel.update({ sandboxMode: mode });
			return `Sandbox mode: ${mode}`;
		},
		auto: (args: string) => {
			const settings = ctx.bridge.getSettingsData();
			const result = executionCommand(
				args,
				settings.executionProfile === "autonomous" ? "autonomous" : "minimal",
				settings.maxIterations,
			);
			if (result.profile) ctx.setExecutionProfile(result.profile);
			return result.text;
		},
		cycleExecutionProfile: () => {
			const next = ctx.cycleExecutionProfile();
			return `Execution mode: ${next === "autonomous" ? "auto" : "minimal"}`;
		},
		cycleInferenceMode: () => {
			ctx.cycleInferenceMode();
			return `Inference mode: ${ctx.inferenceMode}`;
		},
		spawnAgentDirectly: (args: unknown) => {
			const raw = typeof args === "string" ? args : String(args ?? "");
			const task = raw || "Investigate the codebase and report findings";
			ctx.bridge.spawnAgentDirectly(task);
		},
		notifications: () => {
			const history = ctx.notifications.history();
			if (history.length === 0) return "No notifications yet.";
			const icons: Record<string, string> = {
				info: "●",
				success: "✓",
				warning: "⚠",
				error: "×",
			};
			return history
				.map(n => `${icons[n.level] ?? "●"} ${n.message}`)
				.join("\n");
		},
	};
}
