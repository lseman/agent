// ── Slash-command submission dispatcher ────────────────────────────────────

import type { SlashCommandDef } from "../../../features/commands/index.ts";
import { formatContextSize } from "../../../formatting.ts";
import { parseLoopInterval } from "../tui-helpers.ts";
import {
	handleMcp,
	handlePlugins,
	handleStatus,
	handleTheme,
} from "./async-handlers.ts";
import type { SlashCommandsCtx } from "./context.ts";

export function createSlashSubmitHandler(
	ctx: SlashCommandsCtx,
): (
	result: unknown,
	dispatch: string | undefined,
	command: string | undefined,
) => Promise<void> {
	return async (result, dispatch, command) => {
		if (dispatch === "quit") {
			ctx.requestExit();
			return;
		}
		// Add slash command as user message to transcript. Called before local
		// handlers that spawn async work so tool/stream events share this turn.
		if (command?.trim()) {
			ctx.transcript.addTurn(command.trim());
		}
		// Handler return text (may arrive in a second onSubmit with no command).
		if (result) {
			ctx.transcript.addSystemMessage(String(result));
		}
		if (command?.trim()) {
			const cmdName = command.trim().split(/\s+/)[0]?.toLowerCase() || "";
			const args = command.trim().split(/\s+/).slice(1).join(" ");
			const allCmds = ctx.slashPopup.getCommands() as SlashCommandDef[];
			const match = allCmds?.find(
				(c: SlashCommandDef) => c.command.toLowerCase() === cmdName,
			);
			if (match && match.command === "/plugins") {
				void handlePlugins(ctx, args);
			}
			if (match && match.command === "/mcp") {
				void handleMcp(ctx, args);
			}

			if (match && match.command === "/theme") {
				void handleTheme(ctx, args);
			}
			if (match && match.command === "/compact") {
				const trimmed = args.trim().toLowerCase();
				const validMode: "shake" | "auto" | "llm" | "snapcompact" | undefined =
					["shake", "auto", "llm", "snapcompact"].includes(trimmed)
						? (trimmed as "shake" | "auto" | "llm" | "snapcompact")
						: undefined;
				void ctx.bridge.compact(validMode).then(result => {
					if (result === null) {
						ctx.transcript.addSystemMessage("Nothing to compact.");
					} else {
						const modeLabel = validMode ? ` (${validMode})` : "";
						ctx.transcript.addSystemMessage(
							`Context compacted${modeLabel} (${formatContextSize(
								result.tokensBefore,
							)} -> ${formatContextSize(
								result.tokensAfter,
							)}). Saved ${formatContextSize(result.tokensSaved)}.`,
						);
					}
					ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
					ctx.tui.requestRender();
				});
				return;
			}
			if (match && match.command === "/fork") {
				const id = ctx.bridge.fork();
				ctx.transcript.addSystemMessage(
					id ? `Forked conversation (${id}).` : "Nothing to fork.",
				);
				ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
				ctx.tui.requestRender();
				return;
			}
			if (match && match.command === "/branch-summary") {
				void ctx.bridge.branchSummary().then(summary => {
					ctx.transcript.addSystemMessage(
						summary === null
							? "No active branch to summarize."
							: `Branch merged: ${summary}`,
					);
					ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
					ctx.tui.requestRender();
				});
				return;
			}
			if (match && match.command === "/discard-branch") {
				const ok = ctx.bridge.discardBranch();
				ctx.transcript.addSystemMessage(
					ok ? "Branch discarded." : "No active branch.",
				);
				ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
				ctx.tui.requestRender();
				return;
			}
			// Plain /sessions opens the browser. Subcommands such as
			// /sessions clean are handled by the local command handler.
			if (match && match.command === "/sessions" && !args.trim()) {
				ctx.openSessionManager();
				return;
			}
			if (match && match.command === "/loop") {
				const args = command.trim().split(/\s+/).slice(1).join(" ");
				if (args.toLowerCase() === "stop") {
					ctx.loopManager.stop();
					ctx.loopActive = false;
					ctx.transcript.addSystemMessage("Loop stopped.");
					ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
					ctx.tui.requestRender();
					return;
				}
				const parsedInterval = parseLoopInterval(args);
				if (parsedInterval) {
					const { value, unit, prompt, ms } = parsedInterval;
					ctx.loopManager.start(prompt, ms);
					ctx.loopActive = true;
					ctx.transcript.addSystemMessage(
						`🔄 Loop started: "${prompt}" every ${value}${unit}`,
					);
				} else if (args) {
					// No interval specified — default to 5 minutes
					ctx.loopManager.start(args, 5 * 60 * 1000);
					ctx.loopActive = true;
					ctx.transcript.addSystemMessage(
						`🔄 Loop started: "${args}" (default 5m interval)`,
					);
				} else {
					ctx.transcript.addSystemMessage(
						"Usage: /loop <prompt> [interval] — e.g. /loop 5m check the deploy\n" +
							"Or: /loop stop",
					);
				}
				ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
				ctx.tui.requestRender();
				return;
			}
			if (match && match.command === "/goal") {
				ctx.bridge.sendSlash(command);
				return;
			}
			if (match && match.command === "/sandbox") {
				ctx.bridge.sendSlash(command);
				return;
			}
			if (match && match.command === "/new") {
				ctx._autoSaveTurn();
				ctx.currentSessionId = ctx.sessionService.createSession("New Session");
				ctx.bridge.useConversationSession(
					ctx.currentSessionId,
					ctx.sessionService.getRawSession(ctx.currentSessionId) ?? undefined,
				);
				ctx.transcript.clear();
				ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
				ctx.statusPanel.update({ sessionTitle: "New Session" });
				ctx.tui.requestRender();
				return;
			}
			if (match && match.command === "/save") {
				ctx._autoSaveTurn();
				ctx.transcript.addSystemMessage("Session saved.");
				ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
				ctx.tui.requestRender();
				return;
			}
			if (match && match.command === "/rename") {
				if (ctx.currentSessionId && args.trim()) {
					ctx.sessionService.renameSession(ctx.currentSessionId, args.trim());

					ctx.statusPanel.update({ sessionTitle: args.trim() });
					ctx.transcript.addSystemMessage(
						`Session renamed to "${args.trim()}"`,
					);
				}
				ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
				ctx.tui.requestRender();
				return;
			}
			if (match && match.dispatch === "bridge") {
				void ctx.bridge.sendSlash(command.trim());
			}
			if (match && match.dispatch === "state") {
				void handleStatus(ctx);
			}
		}
		ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
		ctx.tui.requestRender();
	};
}
