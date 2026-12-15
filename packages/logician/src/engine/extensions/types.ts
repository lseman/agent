// ── Extension system types ────────────────────────────────────────────────────
// TypeScript extension API for Logician. Extensions can:
// - Subscribe to agent lifecycle events
// - Register LLM-callable tools
// - Register slash commands
// - Interact with the user via UI primitives
// - Persist state across turns

import type {
	AgentMessage,
	BeforeAgentStartResult,
	BeforeProviderRequestContext,
	BeforeProviderRequestResult,
	ToolCall,
} from "../contracts/messages.ts";
import type { HookFailurePolicy } from "../hooks/diagnostics.ts";
import type { EventBus } from "./event-bus.ts";

// ============================================================================
// Event System
// ============================================================================

// The set of event names extensions can subscribe to via ExtensionAPI.on().
export type ExtensionEventType =
	| "tool_call"
	| "tool_result"
	| "before_agent_start"
	| "agent_start"
	| "agent_end"
	| "agent_settled"
	| "agent_error"
	| "agent_retry_start"
	| "agent_retry_end"
	| "turn_start"
	| "turn_end"
	| "message_start"
	| "message_update"
	| "message_end"
	| "tool_execution_start"
	| "tool_execution_update"
	| "tool_execution_end"
	| "context_update"
	| "context"
	| "session_before_compact"
	| "session_compact"
	| "session_shutdown"
	| "session_start"
	| "session_delete"
	| "model_select"
	| "queue_update"
	| "before_provider_request"
	| "after_provider_response";

// Event context — used internally by the runner to pass extra fields to
// handlers alongside the event's own fields.
export interface ExtensionEventContext {
	sessionId: string;
	cwd: string;
	[key: string]: unknown;
}

// Event interface — used internally by the runner.
// Extension handlers receive this shape with { type, context }.
export interface ExtensionEvent {
	type: ExtensionEventType;
	context: ExtensionEventContext;
	[key: string]: unknown;
}

export interface ToolCallEvent extends ExtensionEvent {
	type: "tool_call";
	toolName: string;
	toolCallId: string;
	input: Record<string, unknown>;
	signal?: AbortSignal | undefined;
}

export interface ToolResultEvent extends ExtensionEvent {
	type: "tool_result";
	toolName: string;
	toolCallId: string;
	input: Record<string, unknown>;
	content: string;
	isError: boolean;
	signal?: AbortSignal | undefined;
}

export interface ToolCallDecision {
	block?: boolean | undefined;
	reason?: string | undefined;
	args?: Record<string, unknown> | undefined;
	content?: string | undefined;
	isError?: boolean | undefined;
}

export interface ToolResultPatch {
	content?: string | undefined;
	isError?: boolean | undefined;
	terminate?: boolean | undefined;
}

export interface ExtensionEventMap {
	tool_call: ToolCallEvent;
	tool_result: ToolResultEvent;
	context: ExtensionEvent & {
		type: "context";
		context: ExtensionEventContext & {
			messages: AgentMessage[];
			iteration: number;
		};
	};
	before_agent_start: ExtensionEvent & {
		type: "before_agent_start";
		context: ExtensionEventContext & {
			messages: AgentMessage[];
			prompt: string;
			systemPrompt: string;
		};
	};
	before_provider_request: ExtensionEvent & {
		type: "before_provider_request";
		context: ExtensionEventContext & BeforeProviderRequestContext;
	};
}

export interface ExtensionResultMap {
	tool_call: ToolCallDecision;
	tool_result: ToolResultPatch;
	context: { messages: AgentMessage[] };
	before_agent_start: BeforeAgentStartResult;
	before_provider_request: BeforeProviderRequestResult;
}

export type ExtensionEventFor<E extends ExtensionEventType> =
	E extends keyof ExtensionEventMap
		? ExtensionEventMap[E]
		: ExtensionEvent & { type: E };
export type ExtensionResultFor<E extends ExtensionEventType> =
	E extends keyof ExtensionResultMap ? ExtensionResultMap[E] : undefined;
export type ExtensionEventHandler<
	E extends ExtensionEventType = ExtensionEventType,
> = E extends keyof ExtensionResultMap
	? (
			event: ExtensionEventFor<E>,
			ctx: ExtensionContext,
		) =>
			| ExtensionResultMap[E]
			| undefined
			| Promise<ExtensionResultMap[E] | undefined>
	: (
			event: ExtensionEventFor<E>,
			ctx: ExtensionContext,
		) => void | Promise<void>;

export interface ExtensionHookOptions {
	id?: string | undefined;
	timeoutMs?: number | undefined;
	failurePolicy?: HookFailurePolicy | undefined;
}

// ============================================================================
// Tool Registration
// ============================================================================

interface ToolParameterSchema {
	type: string;
	description?: string;
	required?: boolean | string[];
	properties?: Record<string, ToolParameterSchema>;
	items?: ToolParameterSchema;
}

export interface RegisteredTool {
	name: string;
	readOnly?: boolean;
	label?: string;
	description: string;
	parameters: ToolParameterSchema;
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		ctx: ToolExecutionContext,
	) => Promise<ExtensionToolResult>;
}

interface ToolExecutionContext {
	signal?: AbortSignal | undefined;
	toolCall: ToolCall;
	cwd: string;
	sessionId: string;
}

interface ExtensionToolResult {
	content: string;
	isError?: boolean;
	details?: Record<string, unknown>;
}

// ============================================================================
// Command Registration
// ============================================================================

export type ExtensionCommandResult =
	| string
	| { message: string; submitAsPrompt: boolean };

export interface RegisteredCommand {
	name: string;
	description: string;
	usage?: string;
	acceptsArgs?: boolean;
	handler: (
		args: string,
		ctx: CommandContext,
	) => Promise<ExtensionCommandResult> | ExtensionCommandResult;
}

interface CommandContext {
	sessionId: string;
	cwd: string;
	ui: ExtensionUI;
}

// ============================================================================
// UI Primitives
// ============================================================================

interface ExtensionUI {
	/** Show a notification to the user. */
	notify(message: string, type?: "info" | "warning" | "error"): void;

	/** Show a confirmation dialog. Returns user choice. */
	confirm(
		title: string,
		message: string,
		opts?: { timeoutMs?: number },
	): Promise<boolean>;

	/** Show a text input dialog. Returns user input or undefined. */
	input(
		title: string,
		placeholder?: string,
		opts?: { timeoutMs?: number },
	): Promise<string | undefined>;

	/** Show a selector (single choice). Returns selected option or undefined. */
	select(
		title: string,
		options: Array<{ label: string; description?: string }>,
		opts?: { timeoutMs?: number },
	): Promise<string | undefined>;
}

// ============================================================================
// State Management
// ============================================================================

export interface ExtensionState {
	/** Get a value from persistent state. */
	get<T>(key: string): Promise<T | undefined>;

	/** Set a value in persistent state. */
	set(key: string, value: unknown): Promise<void>;

	/** Delete a key from persistent state. */
	delete(key: string): Promise<void>;

	/** List all keys in persistent state. */
	keys(): Promise<string[]>;
}

// ============================================================================
// Extension Context
// ============================================================================

export interface ExtensionContext {
	/** Scoped cancellation for the current handler invocation. */
	signal?: AbortSignal | undefined;
	/** UI primitives for user interaction. */
	ui: ExtensionUI;

	/** Persistent state for this extension. */
	state: ExtensionState;

	/** Working directory of the current session. */
	cwd: string;

	/** Current session ID. */
	sessionId: string;
}

// ============================================================================
// Extension API (entry point)
// ============================================================================

/** Built-in input shapes. Custom tools can augment this interface. */
export interface ToolHookInputs {
	bash: {
		command?: string;
		commands?: Array<{ id?: string; command: string; timeout?: number }>;
		timeout?: number;
		mode?: "parallel" | "sequential";
		stopOnFailure?: boolean;
		maxConcurrency?: number;
		waitMsBeforeAsync?: number;
		runPersistent?: boolean;
		terminalId?: string;
	};
	read: { path: string; offset?: number; limit?: number };
	write: { path: string; content: string; append?: boolean };
	edit: {
		path: string;
		edits?: Array<{ oldText: string; newText: string; replaceAll?: boolean }>;
		input?: string;
	};
}

type ToolHook<
	N extends keyof ToolHookInputs,
	E extends ToolCallEvent | ToolResultEvent,
	R,
> = (
	input: Readonly<ToolHookInputs[N]>,
	ctx: ExtensionContext,
	event: E,
) => R | undefined | Promise<R | undefined>;

export interface ExtensionAPI {
	/** Filter by exact tool name before invoking the handler. */
	beforeTool<N extends keyof ToolHookInputs & string>(
		name: N,
		handler: ToolHook<N, ToolCallEvent, ToolCallDecision>,
		options?: ExtensionHookOptions,
	): () => void;
	afterTool<N extends keyof ToolHookInputs & string>(
		name: N,
		handler: ToolHook<N, ToolResultEvent, ToolResultPatch>,
		options?: ExtensionHookOptions,
	): () => void;

	/** Subscribe to agent lifecycle events. Returns an unsubscribe function. */
	on<E extends ExtensionEventType>(
		event: E,
		handler: ExtensionEventHandler<E>,
		options?: ExtensionHookOptions,
	): () => void;

	/** Register a custom tool callable by the LLM. */
	registerTool(tool: RegisteredTool): void;

	/** Register a slash command. */
	registerCommand(command: RegisteredCommand): void;

	/** Emit an event to all subscribers (internal use). */
	emit(event: ExtensionEvent): Promise<void>;

	/** Shared messaging channels; subscriptions are owned by this activation. */
	events: EventBus;

	/** Get the current extension's name and path. */
	info: { name: string; path: string };

	/** Optional cleanup when extension is unloaded. */
	unload?: (() => void) | undefined;
}

// ============================================================================
// Extension Loader
// ============================================================================

export interface ExtensionDefinition {
	path: string;
	name: string;
	source: "user" | "project" | "path";
}

export interface LoadExtensionsResult {
	extensions: ExtensionDefinition[];
	diagnostics: Diagnostic[];
}

export interface Diagnostic {
	type: "warning" | "error";
	message: string;
	path: string;
}
