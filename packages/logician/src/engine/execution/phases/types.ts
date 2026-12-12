import type { AgentSettings } from "../../configuration/agent-settings.ts";
import type { RunOutcomeStatus } from "../../contracts/execution-policy.ts";
import type {
	AgentEventSink,
	Message,
	ToolCall,
} from "../../contracts/messages.ts";
import type {
	ResolvedAcceptance,
	verifyAcceptanceCommands,
} from "../../guards/acceptance-contract.ts";
import type { OutputGuard } from "../../guards/output-guard.ts";
import type { SoftToolRequirementManager } from "../../guards/soft-tool-requirement.ts";
import type { TextLoopDetector } from "../../guards/text-loop-detector.ts";
import type {
	ResolvedExecutionPolicy,
	ToolExecutionEvidence,
} from "../../policy/execution-policy.ts";
import type { HarnessInterventionController } from "../../policy/intervention-controller.ts";
import type { RunBudgetController } from "../../policy/run-budget.ts";
import type { AgentRunController } from "../../policy/run-controller.ts";
import type { LLMResponse } from "../../providers/backend.ts";
import type { resolveTokenEncoding } from "../../providers/messages.ts";
import type { ToolRegistry } from "../../tools/registry.ts";
import type { ToolResultCache } from "../../tools/tool-result-cache.ts";

import type { RunAgentLoopConfig, RunAgentLoopContext } from "../agent-loop.ts";

import type { AppendOnlyContextManager } from "../context/append-only-context.ts";
import type { PrefixDivergence } from "../context/prefix-stability.ts";
import type { stopReasonFor } from "../messages.ts";

import type { ProviderTurnState } from "../provider/turn.ts";

import type { ToolBatchResult } from "../tools/batch.ts";

// ── Shared record ────────────────────────────────────────────────────────────

/** Per-turn derived state, rebuilt by beginTurn. */
export interface TurnState {
	toolChoice?: string | undefined;
	turnId: string;
	/** Provider response for this turn (set by requestProviderTurn). */
	response?: LLMResponse;
	/** How this request's payload prefix compared to the previous one. */
	prefixStability?: PrefixDivergence | undefined;
	/** Assistant message recorded by processAssistantResponse. */
	assistant?: Message;
	/** Tool calls parsed from the response. */
	toolCalls?: ToolCall[];
	/** Executed tool batch result. */
	batch?: ToolBatchResult;
	/** Effective stop reason for the turn (set by executeToolCalls). */
	stopReason?: ReturnType<typeof stopReasonFor>;
}

/**
 * Shared record for the agent loop's turn phases: run-level wiring, the
 * canonical conversation, loop counters, and per-turn derived state. Phases
 * read and mutate it in place.
 */
export interface TurnContext {
	// Run-local wiring. Refreshes and hooks may replace fields without
	// mutating the host's context or configuration snapshots.
	readonly context: RunAgentLoopContext;
	readonly config: RunAgentLoopConfig;
	readonly emit: AgentEventSink;
	readonly interventionController: HarnessInterventionController;
	readonly runController: AgentRunController;
	readonly runBudget: RunBudgetController;
	readonly textLoopDetector: TextLoopDetector;
	readonly softToolManager: SoftToolRequirementManager;
	readonly providerTurnState: ProviderTurnState;
	readonly appendOnlyContext: AppendOnlyContextManager;
	readonly cache: ToolResultCache;
	readonly outputGuard: OutputGuard | null | undefined;
	readonly ttsrCoordinator:
		| import("../../rules/ttsr-coordinator.ts").TtsrCoordinator
		| undefined;
	readonly tokenEncoding: ReturnType<typeof resolveTokenEncoding>;
	readonly adaptiveObjective: string;
	readonly maxIterations: number;
	readonly executionPolicy: ResolvedExecutionPolicy;

	// Canonical conversation (phases push to / rebind these).
	messages: Message[];
	newMessages: Message[];
	toolEvidence?: ToolExecutionEvidence[];

	// Loop counters.
	iteration: number;
	pendingMessages: Message[];
	hasMoreToolCalls: boolean;

	// Re-bound mid-run (config refresh).
	settings: AgentSettings;
	registry: ToolRegistry;

	// Run counters.
	performedToolWork: boolean;
	toolFailures: number;
	stagnationNudges: number;
	contextWasCompacted: boolean;
	acceptanceFailed: boolean;
	cachedVerificationResults:
		| Awaited<ReturnType<typeof verifyAcceptanceCommands>>
		| undefined;

	// Acceptance contract (lazy-resolution cache + this run's resolution).
	resolvedAcceptance: ResolvedAcceptance | null;
	resolved: ResolvedAcceptance;

	// Per-turn derived state (rebuilt by beginTurn).
	turn: TurnState;
}

/** Terminal outcome shared by every `finish` path and `finishRun`. */
export interface RunFinishOutcome {
	status: RunOutcomeStatus;
	summary?: string | undefined;
	source: "structured" | "heuristic" | "runtime";
}

export type PhaseOutcome =
	| { kind: "continue" }
	| { kind: "reenter" }
	| { kind: "break" }
	| ({ kind: "finish" } & RunFinishOutcome);

export const CONTINUE: PhaseOutcome = { kind: "continue" };

export const REENTER: PhaseOutcome = { kind: "reenter" };

export const BREAK: PhaseOutcome = { kind: "break" };

/** One phase of a sequence. */
export type LoopPhase = (ctx: TurnContext) => Promise<PhaseOutcome>;
