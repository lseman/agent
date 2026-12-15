import type { HookFailurePolicy } from "../../engine/hooks/diagnostics.ts";
// ── Types ─────────────────────────────────────────────────────────────────────

export type HookEventType =
	| "SessionStart"
	| "SessionEnd"
	| "Stop"
	| "UserPromptSubmit"
	| "PreToolUse"
	| "PostToolUse"
	| "PostToolUseFailure"
	| "PreCompact"
	| "PostCompact";

export interface HookCommand {
	type: "command" | "prompt" | "agent" | "http";
	command?: string;
	prompt?: string;
	agent?: string;
	model?: string;
	url?: string;
	headers?: Record<string, string>;
	timeout?: number;
	failurePolicy?: HookFailurePolicy | undefined;
}

export interface HookEvaluation {
	ok: boolean;
	reason?: string;
}

export type HookEvaluator = (
	command: HookCommand,
	input: string,
	signal: AbortSignal,
) => Promise<HookEvaluation>;

export interface HookExecutionOptions {
	signal?: AbortSignal | undefined;
	env?: NodeJS.ProcessEnv | undefined;
	evaluate?: HookEvaluator | undefined;
}

export interface HookDefinition {
	/** Internal provenance retained while merging manifest and directory hooks. */
	sourceFile?: string | undefined;
	matcher?: string;
	hooks: HookCommand[];
}

export interface LoadedHook {
	disabledReason?: string | undefined;
	commandIndices?: number[] | undefined;
	ecosystem?: "logician" | "claude" | "codex" | "hermes" | undefined;
	originalEvent?: string | undefined;
	sourceFile?: string | undefined;
	id?: string | undefined;
	pluginId: string;
	pluginName: string;
	pluginDir: string;
	eventType: HookEventType;
	definition: HookDefinition;
}

export interface HookContextMessage {
	plugin_id: string;
	plugin_name: string;
	matcher: string;
	content: string;
}

export interface HookExecutionResult {
	errors: string[];
	additional_contexts: string[];
	context_messages: HookContextMessage[];
	initial_user_message: string | null;
	watch_paths: string[];
	raw_output: string;
	decision?: "block" | "approve";
	reason?: string;
	permission_decision?: "allow" | "deny" | "ask";
	permission_reason?: string;
	updated_input?: Record<string, unknown>;
	continue?: boolean;
	stop_reason?: string;
}
