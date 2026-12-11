// ── Functional Agent Loop ─────────────────────────────────────────────────
// Pi-style loop contract for Logician's current backend/tool adapter:
// context + prompts + config + emit => new messages.
//
// The loop body is a sequence of per-turn phases (turn-phases.ts) over a
// shared TurnContext record; this module owns run setup, the loop skeleton,
// and the public contract.

import { resolveAgentSettings } from "../configuration/agent-settings.ts";
import type {
	AgentEventSink,
	AgentMessage,
	Message,
	Tool,
} from "../contracts/messages.ts";
import { resolveEffectiveAcceptance } from "../guards/acceptance-contract.ts";
import { SoftToolRequirementManager } from "../guards/soft-tool-requirement.ts";
import { TextLoopDetector } from "../guards/text-loop-detector.ts";
import { resolveExecutionPolicy } from "../policy/execution-policy.ts";
import { HarnessInterventionController } from "../policy/intervention-controller.ts";
import { RunBudgetController } from "../policy/run-budget.ts";
import { AgentRunController } from "../policy/run-controller.ts";
import { resolveTokenEncoding } from "../providers/messages.ts";
import { TtsrCoordinator } from "../rules/ttsr-coordinator.ts";
import { ToolResultCache } from "../tools/tool-result-cache.ts";
import type { AgentLoopConfig } from "./config.ts";
import { AppendOnlyContextManager } from "./context/append-only-context.ts";
import { runCancellableHook } from "./hooks.ts";
import { emitMessagePair, withSystemPrompt } from "./messages.ts";
import {
	checkRunAbort,
	drainSteering,
	finalizeRun,
	finishRun,
	resolveAcceptance,
	runPhaseSequence,
	settleRun,
	TURN_PHASES,
	type TurnContext,
} from "./phases/index.ts";
import { taskObjectiveFromMessages } from "./policy/adaptive-mode.ts";
import { createProviderTurnState } from "./provider/turn.ts";
import { createToolRegistry } from "./tools/registry.ts";

// Re-exported so existing import paths keep working.
export {
	createSteeringInterruptReason,
	STEERING_INTERRUPT_SUMMARY,
} from "./phases/index.ts";

export interface RunAgentLoopContext {
	systemPrompt?: string | undefined;
	messages: Message[];
	tools?: Tool[] | undefined;
	cwd?: string | undefined;
}

export type RunAgentLoopConfig = AgentLoopConfig;

async function runAgentLoopInternal(
	context: RunAgentLoopContext,
	prompts: Message[],
	config: RunAgentLoopConfig,
	emit: AgentEventSink,
): Promise<Message[]> {
	// The host owns its snapshots. Refreshes and hooks may replace run-local
	// fields without leaking those replacements into a later or concurrent run.
	context = { ...context, messages: [...context.messages] };
	config = { ...config };
	const downstreamEmit = emit;
	let eventSequence = 0;
	const stampedEmit: AgentEventSink = event =>
		downstreamEmit({
			...event,
			seq: ++eventSequence,
			ts: Date.now(),
		});
	const messages = [
		...withSystemPrompt(context.systemPrompt, context.messages),
		...prompts,
	];
	const newMessages: Message[] = [...prompts];
	const settings = resolveAgentSettings(config);
	// Token budgets are only as good as the tokenizer family: resolve the
	// model's BPE encoding once so estimates match the model's vocabulary.
	const tokenEncoding = resolveTokenEncoding(config.backend.model);
	const maxIterations = settings.maxIterations;
	const executionPolicy = resolveExecutionPolicy(settings.executionProfile);
	const interventionController =
		config.interventionController ?? new HarnessInterventionController();
	const runController = config.runController ?? new AgentRunController();
	// ── P0-1: Shared tool result cache ─────────────────────────────────
	const cache = new ToolResultCache(
		config.cacheSize ?? 2000,
		config.cacheTtlMs ?? 60_000,
	);
	const outputGuard = config.outputGuard;
	const ttsrManager = config.ttsrManager;
	const ttsrCoordinator = ttsrManager
		? new TtsrCoordinator(ttsrManager, stampedEmit)
		: undefined;
	const adaptiveObjective = taskObjectiveFromMessages([
		...context.messages,
		...prompts,
	]);
	const providerTurnState = createProviderTurnState();
	const runBudget = new RunBudgetController(
		{
			maxElapsedMs: 30 * 60_000,
			maxTokens: config.maxTotalTokens,
			...config.runBudget,
		},
		Date.now,
		config.durableBudgetState,
		consumption =>
			config.onBudgetConsumed?.(consumption.resource, consumption.amount),
	);
	const textLoopDetector = new TextLoopDetector();
	const softToolManager = new SoftToolRequirementManager();

	const ctx: TurnContext = {
		context,
		config,
		emit: stampedEmit,
		interventionController,
		runController,
		runBudget,
		textLoopDetector,
		softToolManager,
		providerTurnState,
		appendOnlyContext: new AppendOnlyContextManager(),
		cache,
		outputGuard,
		ttsrCoordinator,
		tokenEncoding,
		adaptiveObjective,
		maxIterations,
		executionPolicy,
		messages,
		newMessages,
		iteration: 0,
		pendingMessages: [],
		hasMoreToolCalls: true,
		settings,
		registry: createToolRegistry(
			context,
			config,
			cache,
			context.tools ?? config.tools ?? [],
		),
		performedToolWork: false,
		toolFailures: 0,
		stagnationNudges: 0,
		contextWasCompacted: false,
		acceptanceFailed: false,
		cachedVerificationResults: undefined,
		resolvedAcceptance: null,
		resolved: resolveEffectiveAcceptance({ explicit: undefined }),
		turn: { turnId: "" },
	};

	// Apply beforeAgentStart hook
	ctx.pendingMessages = ctx.config.signal?.aborted
		? []
		: await drainSteering(ctx);
	const beforeAgentStartResult = ctx.config.hooks?.beforeAgentStart
		? await runCancellableHook(
				"before agent start",
				ctx.config.signal,
				hookSignal =>
					ctx.config.hooks?.beforeAgentStart?.(
						{
							prompt: prompts.map(p => p.content).join("\n"),
							systemPrompt: context.systemPrompt ?? "",
							messages: ctx.messages as AgentMessage[],
						},
						hookSignal,
					),
			)
		: undefined;

	await ctx.emit({ type: "agent_start" });
	const promptTurnId = "turn_0";
	for (const prompt of prompts) {
		await emitMessagePair(ctx.emit, promptTurnId, prompt);
	}

	// Apply beforeAgentStart hook results to messages and system prompt
	if (beforeAgentStartResult?.messages) {
		for (const msg of beforeAgentStartResult.messages) {
			ctx.messages.push(msg as Message);
			ctx.newMessages.push(msg as Message);
		}
	}
	if (beforeAgentStartResult?.systemPrompt !== undefined) {
		context.systemPrompt = beforeAgentStartResult.systemPrompt;
		ctx.messages = withSystemPrompt(context.systemPrompt, ctx.messages);
	}
	if (executionPolicy.embeddedPoliciesEnabled) {
		ctx.resolved = resolveAcceptance(ctx);
	}

	while (ctx.iteration < ctx.maxIterations) {
		const abort = await checkRunAbort(ctx);
		if (abort.kind === "finish") return finishRun(ctx, abort);

		const turn = await runPhaseSequence(ctx, TURN_PHASES);
		if (Array.isArray(turn)) return turn;
		if (
			ctx.iteration < ctx.maxIterations &&
			turn.kind !== "break" &&
			(ctx.hasMoreToolCalls || ctx.pendingMessages.length > 0)
		)
			continue;

		const settled = await settleRun(ctx);
		if (settled.kind === "finish") return finishRun(ctx, settled);
		if (settled.kind === "continue") continue;
		break;
	}

	return finalizeRun(ctx);
}

export function runAgentLoop(
	context: RunAgentLoopContext,
	prompts: Message[],
	config: RunAgentLoopConfig,
	emit: AgentEventSink,
): Promise<Message[]> {
	return runAgentLoopInternal(context, prompts, config, emit);
}
