// ── Claude Code compatibility hook layer ────────────────────────────────────
// Adapts the Claude Code plugin hook protocol (JSON over stdin, Claude event
// names, and Claude hook responses) to Logician's native AgentHooks contract.
// This is a compatibility boundary, not Logician's general hook system.

import type {
	AgentConfig,
	AgentHooks,
	Message,
	ToolCall,
} from "../../../engine/index.ts";
import { createUserMessage } from "../../../engine/index.ts";
import { type PluginCommandResult, runHookEvent } from "../runtime.ts";
import type { HookEvaluator } from "./index.ts";

export interface ClaudeCodeHookLayerOptions {
	enabled: boolean;
	sessionId: string;
	transcriptPath: string;
	cwd: string;
	getMatcherValue: (toolName: string) => string;
	runHookEvent?: typeof runHookEvent;
	evaluateHook?: HookEvaluator | undefined;
	onPermissionRequest?: AgentConfig["onPermissionRequest"] | undefined;
	onHookPermissionDenied?: (toolCall: ToolCall) => void;
}

export interface ClaudeCodeHookLayer {
	hooks: AgentHooks | undefined;
	userPromptMessages(prompt: string, signal?: AbortSignal): Promise<Message[]>;
	finalStop(): Promise<void>;
	readonly stopObserved: boolean;
}

export class ClaudeCodeHookBlockedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ClaudeCodeHookBlockedError";
	}
}

export function createClaudeCodeHookLayer(
	options: ClaudeCodeHookLayerOptions,
): ClaudeCodeHookLayer {
	return new RuntimeClaudeCodeHookLayer(options);
}

class RuntimeClaudeCodeHookLayer implements ClaudeCodeHookLayer {
	private stopHookContinuationActive = false;
	private _stopObserved = false;
	private readonly preToolContext = new Map<string, string>();

	constructor(private readonly options: ClaudeCodeHookLayerOptions) {}

	get hooks(): AgentHooks | undefined {
		if (!this.options.enabled) return undefined;
		return {
			beforeToolCall: async ({ toolCall, args }, signal) => {
				const result = await this.run(
					"PreToolUse",
					{
						matcher_value: this.options.getMatcherValue(toolCall.name),
						tool_name:
							this.options.getMatcherValue(toolCall.name).split("|")[0] ??
							toolCall.name,
						tool_use_id: toolCall.id,
						tool_input: args,
					},
					signal,
				);
				const context = contextText(result);
				if (context) this.preToolContext.set(toolCall.id, context);
				const updatedArgs = result?.updated_input ?? args;
				let denied =
					result?.permission_decision === "deny" ||
					result?.decision === "block" ||
					result?.continue === false;
				if (result?.permission_decision === "ask") {
					const decision = await this.options.onPermissionRequest?.(
						{
							toolName: toolCall.name,
							toolCallId: toolCall.id,
							args: updatedArgs,
						},
						signal,
					);
					denied = decision !== "allow" && decision !== "always";
				}
				if (!denied)
					return result?.updated_input ? { args: updatedArgs } : undefined;

				this.options.onHookPermissionDenied?.(toolCall);
				this.preToolContext.delete(toolCall.id);
				const reason =
					result?.permission_reason ||
					result?.stop_reason ||
					context ||
					"Blocked by hook.";
				return {
					content: `Permission denied by hook: ${reason}`,
					isError: true,
				};
			},

			afterToolCall: async ({ toolCall, args, result, isError }, signal) => {
				const preToolContext = this.preToolContext.get(toolCall.id) || "";
				this.preToolContext.delete(toolCall.id);
				const hookResult = await this.run(
					isError ? "PostToolUseFailure" : "PostToolUse",
					{
						matcher_value: this.options.getMatcherValue(toolCall.name),
						tool_name:
							this.options.getMatcherValue(toolCall.name).split("|")[0] ??
							toolCall.name,
						tool_use_id: toolCall.id,
						tool_input: args,
						...(isError ? { tool_error: result } : { tool_response: result }),
					},
					signal,
				);
				const context = [preToolContext, contextText(hookResult)]
					.filter(Boolean)
					.join("\n\n");
				if (!context) return undefined;
				return {
					content: `${result}\n\n<post-tool-use-hook>\n${context}\n</post-tool-use-hook>`,
					isError,
				};
			},

			getFollowUpMessages: async (context, signal) =>
				this.stopFollowUpMessages(context.assistantText, signal),
		};
	}

	get stopObserved(): boolean {
		return this._stopObserved;
	}

	async userPromptMessages(
		prompt: string,
		signal?: AbortSignal,
	): Promise<Message[]> {
		if (!this.options.enabled) return [];
		const result = await this.run(
			"UserPromptSubmit",
			{
				prompt,
				timeout_seconds: 30,
			},
			signal,
		);
		if (
			result?.decision === "block" ||
			result?.permission_decision === "deny" ||
			result?.continue === false
		) {
			throw new ClaudeCodeHookBlockedError(
				result.reason ||
					result.permission_reason ||
					result.stop_reason ||
					contextText(result) ||
					"Prompt blocked by hook.",
			);
		}
		const context = contextText(result);
		return context
			? [
					createUserMessage(
						`<user-prompt-submit-hook>\n${context}\n</user-prompt-submit-hook>`,
					),
				]
			: [];
	}

	async finalStop(): Promise<void> {
		if (!this.options.enabled || this._stopObserved) return;
		await this.run("Stop", { stop_hook_active: false });
	}

	private async stopFollowUpMessages(
		assistantText: string,
		signal?: AbortSignal,
	): Promise<Message[]> {
		this._stopObserved = true;
		const result = await this.run(
			"Stop",
			{
				stop_hook_active: this.stopHookContinuationActive,
				last_assistant_message: assistantText,
			},
			signal,
		);
		if (!result) {
			this.stopHookContinuationActive = false;
			return [];
		}

		const context = contextText(result);
		const blocked =
			result.continue !== false &&
			(result.decision === "block" || result.permission_decision === "deny");
		if (!blocked) {
			this.stopHookContinuationActive = false;
			return [];
		}

		this.stopHookContinuationActive = true;
		return [
			createUserMessage(
				`<stop-hook>\n${context || result.reason || result.permission_reason || "A stop hook requested that you continue instead of ending now."}\n</stop-hook>\n\nContinue the task using the hook guidance above.`,
			),
		];
	}

	private async run(
		eventType: string,
		payload: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<PluginCommandResult | null> {
		try {
			return await (this.options.runHookEvent ?? runHookEvent)(
				eventType,
				{
					session_id: this.options.sessionId,
					transcript_path: this.options.transcriptPath,
					cwd: this.options.cwd,
					...payload,
				},
				{ evaluate: this.options.evaluateHook, signal },
			);
		} catch (error: unknown) {
			if (signal?.aborted) throw signal.reason;
			console.error(`[logician] ${eventType} hook failed:`, error);
			return null;
		}
	}
}

/** Map Logician-native names to the matcher vocabulary used by Claude plugins. */
export function claudeToolMatcherName(toolName: string): string {
	if (toolName.startsWith("mcp__")) return toolName;
	const aliases: Record<string, string> = {
		bash: "Bash",
		read: "Read",
		write: "Write",
		edit: "Edit",
		grep: "Grep",
		todo: "TodoWrite|TaskCreate|TaskUpdate",
		spawn_agent: "Agent",
		ask: "AskUserQuestion",
	};
	return aliases[toolName] ?? toolName;
}

function contextText(result: PluginCommandResult | null): string {
	return (result?.additional_contexts || [])
		.map(item => String(item || "").trim())
		.filter(Boolean)
		.join("\n\n");
}
