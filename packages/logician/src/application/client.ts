import type { PluginCommandResult } from "../adapters/claude-code/runtime.ts";
import type { RuntimeEvent } from "../engine/contracts/events.ts";
import type { AgentProtocolNotification } from "../engine/contracts/protocol.ts";
import type { EventJournalQuery } from "../engine/events/event-journal.ts";
import type {
	AbortResult,
	ExtensionCommandResult,
	Message,
	SessionStore,
} from "../engine/index.ts";
import type { PermissionMode } from "../engine/tools/permissions.ts";
import type {
	RuntimeDiagnosticContext,
	RuntimeEventSubscriptionOptions,
} from "../events/runtime-event-bus.ts";
import type { GoalTracker } from "../features/commands/goal-tracker.ts";
import type {
	McpSnapshotResult,
	McpToggleResult,
} from "../features/mcp/mcp-server-registry.ts";
import type { Skill } from "../features/skills/loader.ts";
import type { SandboxProfile } from "../tools/sandbox.ts";
import type { ModelOption } from "./configuration/model-selector.ts";
import type { RuntimeSettingsView } from "./configuration/settings-gateway.ts";
import type { RuntimeSettingsPatch } from "./types.ts";

/** Client operations shared by interactive and headless execution.
 * Subscribe before init/submission; unsubscribe and stop when finished.
 * init is shared and idempotent; stop closes admission and owns cleanup.
 */
export interface ExecutionClient {
	events: {
		subscribe(
			callback: (notification: AgentProtocolNotification) => void,
		): () => void;
		onError(callback: (error: Error) => void): () => void;
	};
	init(): Promise<Record<string, unknown>>;
	sendMessage(message: string): Promise<void>;
	stop(): Promise<void>;
	getConfig(): {
		baseUrl: string;
		model: string;
		/** Last discovered model; model retains the configured automatic binding. */
		resolvedModel?: string;
		rtkProxyEnabled?: boolean;
		graphicianEnabled?: boolean;
		fffgrepEnabled?: boolean;
		legroomEnabled?: boolean;
	};
	getRunOutcome?(): { status: string; summary?: string } | undefined;
	respondToPermission(
		toolCallId: string,
		decision: "allow" | "deny" | "always",
	): boolean;
	respondToQuestion(questionId: string, answer: string): boolean;
}

/** Conversation control without access to runtime integrations or workers. */
export interface SessionClient extends ExecutionClient {
	cancel(): Promise<AbortResult | null>;
	steer(message: string): void;
	isActive(): boolean;
	getState(): Promise<Record<string, unknown>>;
	getMessages(): Message[];
	restoreHistory(messages: Message[]): boolean;
	useConversationSession(
		sessionId: string,
		durableSession?: SessionStore,
	): void;
	reset(): Promise<void>;
	fork(): string | null;
}

/** Command discovery exposes display data rather than loaders or registries. */
export interface RuntimeCommandClient {
	sendMessage(message: string): Promise<void>;
	getExtensionCommands(): Array<{
		name: string;
		description: string;
		usage?: string;
		acceptsArgs?: boolean;
	}>;
	invokeExtensionCommand(
		name: string,
		args: string,
	): Promise<ExtensionCommandResult | undefined>;
	getPrompts(): Array<{
		name: string;
		slashName: string;
		description: string;
		argumentHint?: string;
	}>;
	invokePrompt(name: string, args: string): boolean;
}

/** Read-only notification history for late or reconnecting interactive clients. */
export interface RuntimeEventClient {
	subscribe(
		callback: (notification: AgentProtocolNotification) => void,
		options?: RuntimeEventSubscriptionOptions,
	): () => void;
	onError(callback: (error: Error) => void): () => void;
	readonly latestSequence: number;
	snapshot(
		query?: EventJournalQuery<RuntimeEvent>,
	): readonly AgentProtocolNotification[];
}

/** Settings operations shared by commands and settings views. */
export interface RuntimeSettingsClient {
	updateSettings(patch: RuntimeSettingsPatch): void;
	getSettingsData(): RuntimeSettingsView;
	setPermissionMode(mode: PermissionMode): void;
	getPermissionMode(): string;
}

/** Read-only context projection, independent of workers and tool registries. */
export interface RuntimeInspectionClient {
	getContext(): string;
	getContextSourceMap(memoryContext?: string): Array<{
		name: string;
		tokens: number;
		detail: string;
	}>;
}

/** The supported interactive harness contract. Headless clients need only ExecutionClient.
 * Construction does not start integrations; init or first submission joins the same startup.
 * Stop closes admission, cancels work, and releases resources exactly once.
 */
export interface RuntimeClient
	extends SessionClient,
		RuntimeCommandClient,
		RuntimeSettingsClient,
		RuntimeInspectionClient {
	readonly events: RuntimeEventClient & {
		reportError(error: unknown, context?: RuntimeDiagnosticContext): void;
	};
	readonly models: {
		options(): ModelOption[];
		selectOption(key: string): { model: string; url: string } | null;
		select(model: string): void;
		cycle(direction?: "forward" | "backward"): string | null;
	};
	readonly goals: { readonly tracker: GoalTracker };
	sendSlash(raw: string): void;
	steerNow(message: string): void;
	steerQueue(message: string): void;
	flushSteeringNow(): number;
	getSteeringMessages(): string[];
	getFollowUpMessages(): string[];
	getNextTurnMessages(): string[];
	clearQueue(): { steering: string[]; followUp: string[]; nextTurn: string[] };
	dropQueuedMessage(displayIndex: number): string | undefined;
	branchSummary(): Promise<string | null>;
	discardBranch(): boolean;
	rewind(): { messages: number; filesRestored: number } | null;
	compact(mode?: "shake" | "auto" | "llm" | "snapcompact"): Promise<{
		tokensSaved: number;
		tokensBefore: number;
		tokensAfter: number;
	} | null>;
	getSkills(): Skill[];
	invokeSkill(name: string, args: string): boolean;
	getSandboxMode(): SandboxProfile;
	cycleSandboxMode(): SandboxProfile;
	getPluginSnapshot(): Promise<PluginCommandResult>;
	setPluginEnabled(
		pluginId: string,
		enabled: boolean,
	): Promise<PluginCommandResult>;
	runPluginCommand(input: string): Promise<string>;
	getMcpSnapshot(): Promise<McpSnapshotResult>;
	setMcpServerEnabled(
		serverName: string,
		enabled: boolean,
	): Promise<McpToggleResult>;
	isMcpLoading(): boolean;
	spawnAgentDirectly(task: string, agent?: string): void;
	urlCompletionSchemes(): string[];
	completeInternalUrl(
		scheme: string,
		query: string,
	): Promise<Array<{
		value: string;
		description?: string;
	}> | null>;
	executeBashCommand(
		command: string,
	): Promise<{ output: string; exitCode: number }>;
	executePythonCommand(
		code: string,
	): Promise<{ output: string; error?: string }>;
}
