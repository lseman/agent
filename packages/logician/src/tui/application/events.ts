// ── Bridge setup & event dispatch ───────────────────────────────────────────
// Wires the RuntimeClient event stream and error stream, and fuses
// bridge-event handling with overlay-opening side effects for
// permission/question requests.

import type { RuntimeClient } from "../../application/index.ts";
import {
	isTranscriptEvent,
	type RuntimeEvent,
} from "../../engine/contracts/events.ts";
import { formatContextSize } from "../../formatting.ts";
import type { Transcript } from "../../persistence/index.ts";
import type { ChoicePopup } from "../overlays/choice-popup.ts";
import type { PermissionPopup } from "../overlays/permission-popup.ts";
import type { QueueManagerOverlay } from "../overlays/queue-manager.ts";
import type { SlashPopup } from "../overlays/slash-popup.ts";
import type { TranscriptDisplay } from "../rendering/transcript/display.ts";
import {
	reduceTurnState,
	type TurnState,
	turnPhaseIsActive,
	turnPhaseLabel,
} from "../state/turn-state.ts";
import type { StatusBar } from "../status/status-bar.ts";
import type { SteerQueue } from "../status/steer-queue.ts";
import type { TodoBar } from "../status/todo-bar.ts";
import type { WorkSurface } from "../status/work-surface.ts";
import type { TuiHandle } from "../terminal/core.ts";
import { theme } from "../terminal/theme.ts";
import { GitStatusMonitor, getGitVersion } from "./diagnostics/git-status.ts";
import { AsyncRefresh } from "./runtime/async-refresh.ts";
import { registerRuntimeCommandContributions } from "./runtime/command-contributions.ts";
import { formatStartupMessage } from "./startup/message.ts";

export interface BridgeEventHandlerCtx {
	tui: TuiHandle;
	bridge: Pick<
		RuntimeClient,
		| "events"
		| "getExtensionCommands"
		| "getPrompts"
		| "getSandboxMode"
		| "getSettingsData"
		| "getState"
		| "init"
		| "invokeExtensionCommand"
		| "invokePrompt"
		| "sendMessage"
		| "setPermissionMode"
	>;
	transcript: Transcript;
	transcriptDisplay: TranscriptDisplay;
	statusPanel: StatusBar;
	todoBar: TodoBar;
	workSurface: WorkSurface;
	steerQueue: SteerQueue;
	queueManager?: QueueManagerOverlay;
	slashPopup: SlashPopup;
	choicePopup: ChoicePopup;
	permissionPopup: PermissionPopup;
	pendingPermission: { toolCallId: string; toolName: string } | null;
	turnState: TurnState;
	configPath?: string;
	workflowMode: "act" | "plan";
	planPhase: "idle" | "planning" | "awaiting_approval" | "executing";
	normalPermissionMode: "acceptAll" | "acceptEdits" | "ask";
	_autoSaveTurn: () => void;
}

function createMcpStatusRefresh(ctx: BridgeEventHandlerCtx) {
	return new AsyncRefresh(
		() => ctx.bridge.getState(),
		state => {
			ctx.statusPanel.update({
				mcpServerCount: Number(state.mcp_servers || 0),
				mcpLoading: false,
			});
			ctx.tui.requestRender();
		},
	);
}

export function setupBridge(ctx: BridgeEventHandlerCtx): () => void {
	let disposed = false;
	const startup = new AbortController();
	const git = new GitStatusMonitor(status => {
		if (disposed) return;
		updateGitFooter(ctx, status);
		ctx.transcriptDisplay.setEmptyStateContext({
			workspace:
				process.cwd().split(/[\\/]/).filter(Boolean).at(-1) ?? process.cwd(),
			branch: status.branch || undefined,
		});
		ctx.tui.requestRender();
	});
	void git.refresh();
	const mcp = createMcpStatusRefresh(ctx);
	const eventHandler = (event: RuntimeEvent): void => {
		if (disposed) return;
		handleEvent(
			ctx,
			event,
			() => {
				void git.refresh();
			},
			() => {
				void mcp.refresh();
			},
		);
	};

	const unsubscribeEvents = ctx.bridge.events.subscribe(notification =>
		eventHandler(notification.event),
	);
	const unsubscribeErrors = ctx.bridge.events.onError(err => {
		if (disposed) return;
		// Also display in transcript so the user sees connection/server errors
		ctx.transcript.addSystemMessage(`Connection error: ${err.message}`);
		ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
		ctx.tui.requestRender();
	});

	// Initialize bridge
	ctx.bridge
		.init()
		.then(async state => {
			if (disposed) return;
			ctx.statusPanel.update({
				contextTokens: Number(state.context_tokens || 0),
				contextMaxTokens: Number(state.context_max_tokens || 0) || undefined,
				sandboxMode: ctx.bridge.getSandboxMode(),
			});
			registerRuntimeCommandContributions(ctx);
			// Don't add startup message when restoring a session — user history
			// is already visible; prepending startup text just causes rendering
			// overlap.
			const turns = ctx.transcript.getTurns();
			if (turns.length === 0) {
				const project = await getGitVersion(process.cwd(), startup.signal);
				if (disposed || ctx.transcript.getTurns().length > 0) return;
				const message = formatStartupMessage(state, {
					configPath: ctx.configPath,
					project: project || "-",
					themeName: theme.name,
				});
				if (message) {
					ctx.transcript.addBannerMessage(message);
					ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
					ctx.tui.requestRender();
				}
			}
		})
		.catch(err => {
			if (disposed) return;
			// Display init/connection errors in transcript so the user knows
			// the agent couldn't start (e.g. server unreachable).
			ctx.transcript.addSystemMessage(`Failed to start agent: ${err.message}`);
			ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
			ctx.tui.requestRender();
		});

	return () => {
		if (disposed) return;
		disposed = true;
		startup.abort();
		git.dispose();
		mcp.dispose();
		unsubscribeEvents();
		unsubscribeErrors();
	};
}

export function handleEvent(
	ctx: BridgeEventHandlerCtx,
	event: RuntimeEvent,
	refreshGit: () => void,
	refreshMcp?: () => void,
): void {
	// Update transcript state
	if (isTranscriptEvent(event)) ctx.transcript.handleEvent(event);
	ctx.turnState = reduceTurnState(ctx.turnState, event);
	ctx.workSurface.setPhase(ctx.turnState.phase);
	ctx.statusPanel.update({ phase: turnPhaseLabel(ctx.turnState.phase) });
	if (turnPhaseIsActive(ctx.turnState.phase)) {
		ctx.statusPanel.startAnimation();
		ctx.transcriptDisplay.startAnimation();
	} else {
		ctx.statusPanel.stopAnimation();
		ctx.transcriptDisplay.stopAnimation();
	}

	switch (event.type) {
		case "todos":
			ctx.todoBar.setPhases(event.phases, event.completedTasks);
			break;
		case "queue_update":
			if (ctx.queueManager?.isVisibleOverlay()) {
				ctx.queueManager.setQueues(
					event.steering ?? [],
					event.followUp ?? [],
					event.nextTurn ?? [],
				);
			}
			ctx.steerQueue.setItems(
				event.steering || [],
				event.followUp || [],
				event.nextTurn || [],
			);
			break;
		case "permission_cancelled": {
			if (ctx.pendingPermission?.toolCallId === event.toolCallId) {
				ctx.pendingPermission = null;
				ctx.permissionPopup.hide();
				ctx.tui.removeOverlay(ctx.permissionPopup);
			}
			break;
		}
		case "permission_request": {
			ctx.pendingPermission = {
				toolCallId: event.toolCallId,
				toolName: event.toolName,
			};
			const preview = JSON.stringify(event.args ?? {}).slice(0, 500);
			ctx.permissionPopup.setToolInfo(event.toolName, preview);
			ctx.permissionPopup.setChoices([
				{
					value: "allow",
					label: "Allow once",
					description: "Run this tool for this call only",
				},
				{
					value: "always",
					label: "Always allow",
					description: `Allow ${event.toolName} without asking`,
				},
				{ value: "deny", label: "Deny", description: "Block this tool call" },
			]);
			ctx.permissionPopup.show();
			const overlay = ctx.tui.showOverlay(ctx.permissionPopup, {
				anchor: "aboveInput",
				align: "left",
				maxHeight: 14,
			});
			overlay.focus();
			ctx.statusPanel.update({ phase: "permission" });
			ctx.statusPanel.stopAnimation();
			ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
			break;
		}
		case "question_cancelled": {
			if (ctx.choicePopup.getQuestionId() === event.questionId) {
				ctx.choicePopup.hide();
				ctx.tui.removeOverlay(ctx.choicePopup);
			}
			break;
		}
		case "question_request": {
			ctx.choicePopup.setQuestionId(event.questionId);
			ctx.choicePopup.setQuestions(event.questions);
			ctx.choicePopup.show();
			const overlay = ctx.tui.showOverlay(ctx.choicePopup, {
				anchor: "aboveInput",
				align: "left",
				maxHeight: 24,
			});
			overlay.focus();
			break;
		}
		case "token":
		case "thinking_token":
		case "message_update":
		case "message_reasoning_update":
		case "tool_call_start":
		case "tool_call_update":
		case "tool_call_id_update":
		case "tool_execution_update":
		case "subagent_chunk":
		case "subagent_lifecycle":
			break;
		case "agent_retry_start":
			ctx.statusPanel.update({ phase: "retrying" });
			break;
		case "agent_retry_end":
			ctx.statusPanel.update({ phase: event.success ? "thinking" : "error" });
			break;
		case "ttsr_injected": {
			// XML-like rule content renders as a system notice (◇ SYSTEM + │ border).
			const content = event.ruleContent;
			const isXmlLike = isXmlLikeTtsrContent(content);
			const text = isXmlLike
				? `[System] ${content.trim()}`
				: `Interrupted stream: ${content}`;
			const rules = event.ruleNames.join(", ");
			const label = isXmlLike ? `TTSR: ${rules}` : `TTSR Rule "${rules}"`;
			ctx.transcript.handleEvent({
				type: "notice",
				level: "info",
				label,
				text,
			});
			ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
			ctx.tui.requestRender();
			break;
		}
		case "ttsr_queued":
			ctx.transcript.handleEvent({
				type: "notice",
				level: "info",
				label: `TTSR Rule "${event.ruleName}"`,
				text: "Rule queued for next turn.",
			});
			ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
			ctx.tui.requestRender();
			break;
		case "ttsr_triggered":
			// Stream interrupts already surface via ttsr_injected, and in-stream
			// reminders via the queue; only judged verdicts need their own notice.
			if (event.streamKey.startsWith("judge:")) {
				ctx.transcript.handleEvent({
					type: "notice",
					level: "info",
					label: `TTSR judge: ${event.ruleNames.join(", ")}`,
					text: "Rule judge flagged the last output; a warning is queued.",
				});
				ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
				ctx.tui.requestRender();
			}
			break;
		case "runtime_status":
			ctx.statusPanel.update({
				runPhase: event.runPhase,
				runtimeRetry: event.retry,
				runtimeRepair: event.repair,
				activeSubagents: event.activeSubagents,
			});
			break;
		case "agent_error":
			ctx.transcript.handleEvent({
				type: "notice",
				level: event.recoverable ? "warn" : "error",
				label: `Agent error: ${event.phase}`,
				text: event.message,
			});
			ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
			break;
		case "tool_execution_start":
			ctx.workSurface.recordToolStart(
				event.toolCallId,
				event.toolName,
				event.args,
			);
			break;
		case "tool_execution_end":
			ctx.workSurface.recordToolEnd(
				event.toolCallId,
				event.toolName,
				event.result,
				event.isError,
			);
			if (
				!event.isError &&
				["edit", "write", "git", "bash"].includes(event.toolName)
			) {
				refreshGit();
			}
			break;
		case "turn_end": {
			if (event.turnId === "reload") registerRuntimeCommandContributions(ctx);
			// Auto-save the completed turn
			ctx._autoSaveTurn();
			ctx.tui.setIsStreaming(false);
			refreshGit();
			ctx.statusPanel.update({
				turnCount: ctx.transcript.getTurns().length,
				messageCount: ctx.transcript.getMessageCount(),
			});
			// Send desktop notification on turn completion.
			const turnNumber = ctx.transcript.getTurns().length;
			ctx.tui.sendNotification("Logician", `Turn ${turnNumber} complete`);

			if (ctx.planPhase === "planning") {
				ctx.planPhase = "awaiting_approval";
				ctx.choicePopup.setQuestionId("__plan_approval__");
				ctx.choicePopup.setQuestions([
					{
						id: "decision",
						header: "Plan approval",
						question: "Approve this plan and execute it?",
						choices: [
							{ value: "approve", label: "Approve and execute" },
							{
								value: "reject",
								label: "Reject",
								description: "Do not execute the plan",
							},
						],
					},
				]);
				ctx.choicePopup.show();
				ctx.tui
					.showOverlay(ctx.choicePopup, {
						anchor: "aboveInput",
						align: "left",
						maxHeight: 14,
					})
					.focus();
			} else if (ctx.planPhase === "executing") {
				ctx.planPhase = "idle";
				ctx.bridge.setPermissionMode(ctx.normalPermissionMode);
			}
			break;
		}
		case "turn_start":
			ctx.workSurface.startRun();
			ctx.tui.setIsStreaming(true);
			break;
		case "agent_iteration_start":
			ctx.workSurface.startTurn();
			break;
		case "phase":
			if (event.state === "ready") {
				ctx.statusPanel.update({
					turnCount: ctx.transcript.getTurns().length,
					messageCount: ctx.transcript.getMessageCount(),
				});
			}
			break;
		case "context_update":
			ctx.workSurface.setContext(
				Number(event.tokens || 0),
				Number(event.maxTokens || 0) || undefined,
			);
			ctx.statusPanel.update({
				contextTokens: Number(event.tokens || 0),
				contextMaxTokens: Number(event.maxTokens || 0) || undefined,
				contextCompacted: event.compacted === true,
				...(typeof event.cachedTokens === "number" && {
					cacheReadTokens: event.cachedTokens,
				}),
				...(event.promptTokens !== undefined && {
					promptTokens:
						typeof event.promptTokens === "number"
							? event.promptTokens
							: undefined,
				}),
				...(event.completionTokens !== undefined && {
					completionTokens:
						typeof event.completionTokens === "number"
							? event.completionTokens
							: undefined,
				}),
			});
			break;
		case "compaction": {
			const before = event.tokensBefore;
			const after = event.tokensAfter;
			if (
				typeof before !== "number" ||
				typeof after !== "number" ||
				!Number.isFinite(before) ||
				!Number.isFinite(after) ||
				before < 0 ||
				after < 0
			)
				break;
			const reduced = after < before;
			const sizes = `${formatContextSize(before)} -> ${formatContextSize(after)}`;
			ctx.transcript.handleEvent({
				type: "notice",
				level: "info",
				label: "Compaction",
				text: reduced
					? `Context compacted (${sizes}).`
					: `Compaction saved no tokens (${sizes}).`,
			});
			ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
			ctx.statusPanel.update({
				...(reduced ? { phase: "compacted" } : {}),
				contextTokens: after,
				contextCompacted: reduced,
			});
			break;
		}
		case "model_select":
			ctx.statusPanel.update({ model: event.model });
			break;
		case "notice":
			if (event.label === "Sandbox") {
				ctx.statusPanel.update({ sandboxMode: ctx.bridge.getSandboxMode() });
			} else if (event.label === "Execution") {
				ctx.statusPanel.update({
					executionProfile:
						ctx.bridge.getSettingsData().executionProfile === "autonomous"
							? "autonomous"
							: "minimal",
				});
			} else if (event.label === "MCP") {
				if (refreshMcp) refreshMcp();
				else {
					// Standalone dispatchers have no setup lifetime; still observe failures.
					void createMcpStatusRefresh(ctx).refresh();
				}
			}
			break;
		case "diagnostic":
			// The following notice is the human-readable transcript projection.
			// Keep this structured event available to replay/automation clients
			// without rendering the same failure twice in the TUI.
			break;
		case "repair_nudge":
			ctx.transcript.addSystemMessage(
				`Tool-call repair: ${event.message || "recovered malformed tool call"}`,
			);
			ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
			break;
		case "memory_update": {
			if (event.kind === "observations_added") {
				const previews = (event.items ?? [])
					.slice(0, 3)
					.map(item => `[${item.id}] ${item.content.slice(0, 120)}`)
					.join("\n");
				ctx.transcript.addSystemMessage(
					`Memory added: ${event.count} observation${event.count === 1 ? "" : "s"}` +
						(previews ? `\n${previews}` : ""),
				);
			} else if (event.kind === "reflections_added") {
				ctx.transcript.addSystemMessage(
					`Memory synthesized: ${event.count} reflection${event.count === 1 ? "" : "s"}`,
				);
			} else if (event.kind === "reflections_evolved") {
				ctx.transcript.addSystemMessage(
					`Memory evolved: ${event.count} existing reflection${event.count === 1 ? "" : "s"}`,
				);
			} else if (event.kind === "observations_dropped") {
				ctx.transcript.addSystemMessage(
					`Memory compacted: ${event.count} observation${event.count === 1 ? "" : "s"} archived.`,
				);
			}
			ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
			break;
		}
		case "steered":
			// The current turn is still streaming, so this can't become a new
			// turn (that would hijack currentTurnId away from the in-flight
			// assistant message — see Transcript.addTurn). Render it inline as
			// a normal user-message line at the point it landed, the same way
			// Claude Code shows a steer arriving mid-turn.
			ctx.transcript.addSteeredMessage(String(event.message || ""));
			ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
			break;
		case "policy_evaluation":
			if (event.status === "failed") {
				ctx.transcript.addSystemMessage(
					`Policy ${event.policyId} failed${event.error ? `: ${event.error}` : "."}`,
				);
				ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
			}
			break;
		default:
			assertNever(event);
	}

	ctx.tui.requestRender();
}

function updateGitFooter(
	ctx: BridgeEventHandlerCtx,
	git: import("./diagnostics/git-status.ts").GitStatusSnapshot,
): void {
	ctx.statusPanel.update({
		branch: git.branch,
		gitCommit: git.commit,
		gitModified: git.modified,
		gitStaged: git.staged,
		gitUntracked: git.untracked,
		gitAhead: git.ahead,
		gitBehind: git.behind,
		gitAddedLines: git.addedLines,
		gitRemovedLines: git.removedLines,
	});
}

function assertNever(value: never): never {
	throw new Error(
		`Unhandled runtime event: ${String((value as { type?: unknown }).type)}`,
	);
}
/** Check if TTSR rule content looks like XML (triggers system-notice rendering). */
function isXmlLikeTtsrContent(content: string): boolean {
	if (!content.startsWith("<")) return false;
	return />[\s\S]*<\/[a-z]/i.test(content) || /^<[^>]+\/>$/i.test(content);
}
