/**
 * Shared wire protocol types for logician sessions and collaboration.
 *
 * This package provides the canonical types for messages, events, sessions,
 * and frames used across all logician packages. It draws inspiration from
 * the oh-my-pi wire protocol to ensure consistency across the OMP ecosystem.
 *
 * Usage:
 * ```typescript
 * import type { WireMessage, AgentEvent, SessionEntry } from "@logician/wire";
 * ```
 */

// ── Content blocks ───────────────────────────────────────────────────────────

/** Plain text content in a wire message. */
export interface TextContent {
	type: "text";
	text: string;
}

/** Image content in a wire message. */
export interface ImageContent {
	type: "image";
	data: string;
	mimeType: string;
}

/** Thinking/reasoning content emitted by models that support it. */
export interface ThinkingContent {
	type: "thinking";
	/** Accumulated reasoning text so far (not a delta). */
	thinking: string;
}

/** Thinking content that was redacted for privacy/security reasons. */
export interface RedactedThinkingContent {
	type: "redacted_thinking";
	/** Original thinking was redacted; this may contain a placeholder or summary. */
	redacted?: boolean;
}

/** Tool call content emitted by assistant messages. */
export interface ToolCallContent {
	type: "tool_call";
	id: string;
	name: string;
	arguments: string;
}

/** Union of all content block types an assistant message can carry. */
export type AssistantContent =
	| TextContent
	| ThinkingContent
	| RedactedThinkingContent
	| ToolCallContent;

/** Why the model ended its turn. */
export type StopReason =
	| "stop"
	| "length"
	| "toolUse"
	| "tool_calls"
	| "error"
	| "aborted"
	| "loop_detected";

/** Token usage reported by the provider. */
export interface WireUsage {
	promptTokens: number;
	completionTokens: number;
	totalTokens: number;
	cachedTokens?: number;
}

// ── Messages ─────────────────────────────────────────────────────────────────

/** A user message — the human (or system) initiates the conversation. */
export interface UserMessage {
	role: "user";
	content: string | AssistantContent[];
	name?: string;
	timestamp?: number;
}

/** A developer/system message — sets the system prompt or rules. */
export interface DeveloperMessage {
	role: "developer" | "system";
	content: string;
	name?: string;
	timestamp?: number;
}

/** A tool call from an assistant message. */
export interface ToolCall {
	id: string;
	name: string;
	arguments: string;
}
/** A readable reference to retained tool output. */
export interface ToolResource {
	uri: string;
	mimeType: string;
	size: number;
}

/** A tool result from tool execution. */
export interface ToolResult {
	/** The tool call ID this result is for (optional for backwards compatibility). */
	toolCallId?: string;
	/** The result content. */
	content: string;
	/** Structured metadata the tool returned. */
	details?:
		| (Record<string, unknown> & { resource?: ToolResource | undefined })
		| undefined;
	/** Explicit failure status. Prefer setting this on every structured result. */
	isError?: boolean | undefined;
	/** Whether the agent should terminate after this result. */
	terminate?: boolean | undefined;
}

/** An assistant message — the model's response. */
export interface AssistantMessage {
	role: "assistant";
	content: string | null;
	/** Content blocks: text, thinking, tool calls. */
	contentBlocks?: AssistantContent[];
	/** Legacy field — use contentBlocks instead. */
	tool_calls?: ToolCall[];
	name?: string;
	timestamp?: number;
	/** Why the model ended its turn. */
	stopReason?: StopReason;
}

/** A tool result message — the result of executing a tool call. */
export interface ToolResultMessage {
	role: "tool";
	tool_call_id: string;
	content: string | null;
	/** Structured metadata the tool returned. */
	details?: Record<string, unknown>;
	timestamp?: number;
	/** Whether the tool execution failed. */
	isError?: boolean;
}

/** Union of all wire message types. */
export type WireMessage =
	| UserMessage
	| DeveloperMessage
	| AssistantMessage
	| ToolResultMessage;

// ── Session entries (persisted conversation history) ─────────────────────────

/** Base type for all session entries. */
export interface EntryBase {
	/** Monotonic sequence number. */
	seq: number;
	/** ISO timestamp. */
	timestamp: number;
}

/** A message entry — represents a single message in the session. */
export interface MessageEntry extends EntryBase {
	type: "message";
	message: WireMessage;
}

/** A custom message entry — injected by tools, hooks, or the system. */
export interface CustomMessageEntry extends EntryBase {
	type: "custom_message";
	/** Custom message type identifier. */
	customType: string;
	/** Custom message details. */
	details: Record<string, unknown>;
}

/** A compaction entry — records that context was compacted. */
export interface CompactionEntry extends EntryBase {
	type: "compaction";
	/** Reason for compaction (e.g. "auto", "manual", "budget"). */
	reason: string;
	/** Token count before compaction. */
	tokensBefore: number;
	/** Token count after compaction. */
	tokensAfter: number;
	/** Number of messages removed. */
	messagesRemoved: number;
}

/** A branch summary entry — records a branch merge/recovery. */
export interface BranchSummaryEntry extends EntryBase {
	type: "branch_summary";
	/** Branch ID that was merged. */
	branchId: string;
	/** Number of messages recovered. */
	messagesRecovered: number;
}

/** A model change entry — records a model switch mid-session. */
export interface ModelChangeEntry extends EntryBase {
	type: "model_change";
	/** Previous model ID. */
	fromModel: string;
	/** New model ID. */
	toModel: string;
	/** Reason for the change. */
	reason?: string;
}

/** A thinking level change entry — records when thinking/reasoning level changes. */
export interface ThinkingLevelChangeEntry extends EntryBase {
	type: "thinking_level_change";
	/** Previous thinking level. */
	fromLevel: string;
	/** New thinking level. */
	toLevel: string;
}

/** Union of all session entry types. */
export type SessionEntry =
	| MessageEntry
	| CustomMessageEntry
	| CompactionEntry
	| BranchSummaryEntry
	| ModelChangeEntry
	| ThinkingLevelChangeEntry;

// ── Events (live session protocol) ──────────────────────────────────────────

/** An agent event — live events emitted during session execution. */
export type AgentEvent =
	// Session lifecycle
	| { type: "agent_start" }
	| {
			type: "agent_end";
			status: "completed" | "failed" | "cancelled";
			summary?: string;
	  }
	// Turn lifecycle
	| { type: "turn_start"; turnId: string }
	| { type: "turn_end"; turnId: string; stopReason?: StopReason }
	// Message lifecycle (streaming)
	| {
			type: "message_start";
			turnId: string;
			role: "user" | "assistant" | "tool" | "system";
	  }
	| { type: "text_start"; turnId: string }
	| { type: "text_delta"; turnId: string; delta: string }
	| { type: "text_end"; turnId: string }
	| { type: "message_update"; turnId: string; message: WireMessage }
	| { type: "message_end"; turnId: string; message?: WireMessage }
	// Tool execution lifecycle
	| {
			type: "tool_execution_start";
			toolCallId: string;
			toolName: string;
			args: unknown;
	  }
	| {
			type: "tool_execution_update";
			toolCallId: string;
			toolName: string;
			partialResult: unknown;
	  }
	| {
			type: "tool_execution_end";
			toolCallId: string;
			toolName: string;
			result: unknown;
			isError?: boolean;
	  }
	// Thinking/reasoning
	| { type: "thinking_start"; turnId?: string }
	| { type: "thinking_delta"; turnId?: string; delta: string }
	| { type: "thinking_end"; turnId?: string }
	// System events
	| {
			type: "notice";
			level: "info" | "warning" | "error";
			message: string;
			source?: string;
	  }
	| { type: "phase"; phase: "thinking" | "tool" | "idle" }
	| { type: "model_select"; model: string; index: number }
	// Budget
	| { type: "budget_exhausted"; usedTokens: number; limitTokens: number }
	| { type: "error"; message: string; error?: unknown }
	// Compaction
	| { type: "auto_compaction_start"; reason: string; action: string }
	| {
			type: "auto_compaction_end";
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	// Retry
	| {
			type: "auto_retry_start";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| {
			type: "auto_retry_end";
			success: boolean;
			attempt: number;
			finalError?: string;
	  }
	// Thinking level
	| { type: "thinking_level_changed"; thinkingLevel?: string }
	| { type: "thinking_level_clamped"; level: string; reason: string };

// ── State & agents ──────────────────────────────────────────────────────────

/** Wire model information. */
export interface WireModel {
	/** Model ID (e.g. "anthropic/claude-opus-4"). */
	id: string;
	/** Model family (e.g. "claude-4"). */
	family?: string;
	/** Whether the model supports thinking/reasoning. */
	thinkingEnabled?: boolean;
}

/** Context usage information. */
export interface ContextUsage {
	tokensUsed: number;
	tokensLimit: number;
	promptTokens: number;
	completionTokens: number;
	cachedTokens?: number;
}

/** A participant in a collaboration session. */
export interface Participant {
	/** Participant ID (UUID). */
	id: string;
	/** Display name. */
	name: string;
	/** Whether this is the current user. */
	isCurrentUser: boolean;
}

/** Debounced footer snapshot broadcast by the host. */
export interface SessionState {
	/** Current model. */
	model?: WireModel;
	/** Current token usage. */
	usage?: ContextUsage;
	/** Last turn ID. */
	lastTurnId?: string;
	/** Last message timestamp. */
	lastActivity?: number;
	/** Number of participants. */
	participantCount?: number;
}

/** Snapshot of an agent's state for collaboration. */
export interface AgentSnapshot {
	/** Agent ID. */
	agentId: string;
	/** Agent name. */
	name: string;
	/** Whether the agent is currently running. */
	isRunning: boolean;
	/** Current turn number. */
	currentTurn: number;
	/** Agent status. */
	status: "idle" | "running" | "paused" | "failed";
}

// ── Bus payloads (subagent lifecycle/progress) ──────────────────────────────

/** Progress update from a subagent. */
export interface AgentProgress {
	/** Agent ID. */
	agentId: string;
	/** Progress percentage (0-100). */
	progress: number;
	/** Current status message. */
	message: string;
}

/** Payload for subagent progress events. */
export interface SubagentProgressPayload {
	agentId: string;
	progress: number;
	message?: string;
}

/** Payload for subagent lifecycle events. */
export interface SubagentLifecyclePayload {
	agentId: string;
	lifecycle: "started" | "running" | "completed" | "failed" | "cancelled";
}

// ── Frames (wire protocol communication) ────────────────────────────────────

/** UI select item for collaboration. */
export type CollabUiSelectItem =
	| string
	| { label: string; description?: string };

/** Response value from a collab UI request. */
export type CollabUiResponseValue = string | undefined;

/** Draft of a collab UI request before reqId is assigned. */
export type CollabUiRequestDraft =
	| {
			t: "select";
			options: CollabUiSelectItem[];
			title: string;
			placeholder: string;
	  }
	| { t: "text"; title: string; placeholder: string; multiline?: boolean }
	| { t: "confirm"; title: string; message: string };

/** A collab UI request with a unique request ID. */
export type CollabUiRequest = CollabUiRequestDraft & { reqId: number };

/** EventBus channels mirrored to guests (subagent traffic only). */
export type BusChannel = "task:subagent:progress" | "task:subagent:lifecycle";

/** Guest → host frames. */
export type GuestFrame =
	| { t: "hello"; proto: number; peerId: number }
	| { t: "prompt"; text: string; images?: ImageContent[] }
	| { t: "ui-response"; reqId: number; value?: CollabUiResponseValue }
	| { t: "abort" }
	| {
			t: "agent-cmd";
			cmd: "chat" | "kill" | "revive";
			agentId: string;
			text?: string;
	  }
	| { t: "fetch-transcript"; reqId: number; agentId: string; fromByte: number };

/** Host → guest frames. */
export type HostFrame =
	| { t: "welcome"; proto: number; peerId: number }
	| { t: "snapshot-chunk"; entries: SessionEntry[]; final: boolean }
	| { t: "entry"; entry: SessionEntry }
	| { t: "event"; event: AgentEvent }
	| { t: "state"; state: SessionState }
	| { t: "bus"; channel: BusChannel; data: unknown }
	| { t: "agents"; agents: AgentSnapshot[] }
	| { t: "ui-request"; request: CollabUiRequest }
	| { t: "ui-request-end"; reqId: number }
	| {
			t: "transcript";
			reqId: number;
			text: string;
			newSize: number;
			error?: string;
	  }
	| { t: "bye"; reason: string }
	| { t: "error"; message: string };

/** Union of all wire frames. */
export type WireFrame = GuestFrame | HostFrame;

// ── Protocol constants ──────────────────────────────────────────────────────

/** Wire protocol version carried in `hello`; hosts reject mismatches. */
export const COLLAB_PROTO = 3;

/** Parameter key used for intent tracing (e.g. prompt explanation/reasoning). */
export const INTENT_FIELD = "i";

/** Plaintext envelope prefix: `[4B uint32 BE peerId][sealed payload]`. */
export const ENVELOPE_HEADER_LENGTH = 4;

/** Room ID length in bytes (16 bytes = 128 bits). */
export const ROOM_ID_BYTES = 16;

/** AES-256-GCM room key length in bytes. */
export const ROOM_KEY_BYTES = 32;

/** Random write token length in bytes (16 bytes = 128 bits). */
export const WRITE_TOKEN_BYTES = 16;

/** Default public relay URL. */
export const DEFAULT_RELAY_URL = "wss://my.omp.sh";

/** Default share viewer/upload base URL. */
export const DEFAULT_SHARE_URL = "https://my.omp.sh/s";

/** Parsed collaboration link. */
export interface ParsedCollabLink {
	roomId: string;
	key: string;
	writeToken?: string;
}

// ── Relay control messages ──────────────────────────────────────────────────

/** Relay → host control message. */
export type RelayControlToHost = {
	t: "peer-joined" | "peer-left";
	peer: number;
};

/** Relay → guest control message. */
export type RelayControlToGuest = { t: "room-closed" };

/** Union of relay control messages. */
export type RelayControlMessage = RelayControlToHost | RelayControlToGuest;

// ── Re-exports from stream (if available) ───────────────────────────────────
// The stream module provides types for Twitch-style live screen sharing.
// It's optional — only import if you need stream types.
// export * from "./stream";
