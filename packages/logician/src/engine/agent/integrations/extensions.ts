import type { ContextCompactor } from "../../execution/config.ts";

// ── Extension/hook runtime composition for AgentHarness ────────────────────
// Builds the effective AgentConfig (tools + hooks) for a turn: merges
// extension tools, builds a fresh HookBus layering builtin safeguards, the
// harness's own queue-draining, extensions, claude-code compat, and
// caller-supplied hooks (in that override order). Mirrors queue-ops.ts's
// Deps pattern — the harness owns the mutable fields and supplies them here.

import { resolveModelContextWindow } from "../../configuration/models.ts";
import type { CompactionSettings } from "../../context/compaction/engine/index.ts";
import type { AgentConfig } from "../../contracts/config.ts";
import type {
	AgentEvent,
	AgentHooks,
	Message,
	Tool,
} from "../../contracts/messages.ts";
import type { ExtensionRunner } from "../../extensions/runner.ts";
import type { RegisteredTool } from "../../extensions/types.ts";
import type { LoopDetector } from "../../guards/loop-detector.ts";
import { HookBus } from "../../hooks/bus.ts";
import { extensionHooks, runControlHooks } from "../../hooks/contracts.ts";
import { buildBuiltinHooks } from "../../hooks/defaults/builtin-hooks.ts";
import type { FileCheckpoints } from "../../persistence/file-checkpoints.ts";
import type { HarnessInterventionController } from "../../policy/intervention-controller.ts";
import type { AgentRunController } from "../../policy/run-controller.ts";

export interface ExtensionRuntimeDeps {
	fileCheckpoints: FileCheckpoints;
	getExtensionRunner: () => ExtensionRunner | undefined;
	getHooksEnabled: () => boolean;
	getSessionId: () => string;
	getTranscriptPath: () => string;
	getCwd: () => string;
	getConfigTools: () => Tool[] | undefined;
	loopDetector: LoopDetector;
	interventions: HarnessInterventionController;
	emit: (event: AgentEvent) => void;
	/** Steering/follow-up messages drained from the harness's own queues. */
	drainHooks: () => AgentHooks;
	/** The session's current compaction settings (mode, frame options). */
	getCompactionSettings?: (() => Partial<CompactionSettings>) | undefined;
	compactContext?: ContextCompactor | undefined;
}

function wrapExtensionTool(
	deps: ExtensionRuntimeDeps,
	tool: RegisteredTool,
): Tool {
	return {
		name: tool.name,
		...(tool.readOnly !== undefined ? { readOnly: tool.readOnly } : {}),
		description: tool.description,
		parameters: tool.parameters as unknown as Record<string, unknown>,
		execute: async (args, ctx) => {
			const result = await tool.execute(
				`extension_${tool.name}_${Date.now()}`,
				args,
				{
					toolCall: {
						id: `extension_${tool.name}`,
						name: tool.name,
						arguments: JSON.stringify(args),
					},
					cwd: ctx.cwd ?? deps.getCwd(),
					signal: ctx.signal,
					sessionId: deps.getSessionId(),
				},
			);
			return {
				content: result.content,
				details: result.details,
				isError: result.isError,
			};
		},
	};
}

export function resolveRuntimeTools(
	deps: ExtensionRuntimeDeps,
	config: AgentConfig,
): Tool[] {
	const extensionTools =
		deps
			.getExtensionRunner()
			?.getTools()
			.map(tool => wrapExtensionTool(deps, tool)) ?? [];
	return [...(config.tools ?? []), ...extensionTools];
}

export async function runExtensionBeforeAgentStart(
	deps: ExtensionRuntimeDeps,
	promptText: string,
	systemPrompt: string,
	history: Message[],
): Promise<
	| { messages?: Message[] | undefined; systemPrompt?: string | undefined }
	| undefined
> {
	const runner = deps.getExtensionRunner();
	if (!runner) return undefined;

	const ctx = {
		sessionId: deps.getSessionId(),
		cwd: deps.getCwd(),
		prompt: promptText,
		systemPrompt,
		messages: [...history],
	};

	let nativeMessages: Message[] | undefined;
	let nativeSystemPrompt: string | undefined;

	// Emit before_agent_start to native extensions.
	if (runner.hasHandlers("before_agent_start")) {
		const result = await runner.emitToAll({
			type: "before_agent_start",
			context: ctx,
		});
		// Native extensions return { messages, systemPrompt } directly
		if (result && typeof result === "object") {
			const value = result as {
				messages?: Message[] | undefined;
				systemPrompt?: string | undefined;
			};
			nativeMessages = Array.isArray(value.messages)
				? value.messages
				: undefined;
			nativeSystemPrompt =
				typeof value.systemPrompt === "string" ? value.systemPrompt : undefined;
		}
	}

	return {
		messages: nativeMessages,
		systemPrompt: nativeSystemPrompt,
	};
}

/** Compose the effective AgentConfig (tools + hooks) for one turn. */
export function withExtensionRuntime(
	deps: ExtensionRuntimeDeps,
	run: AgentRunController,
	config: AgentConfig,
	pluginHookLayer?: { hooks?: AgentHooks },
): AgentConfig {
	const runner = deps.getExtensionRunner();
	const tools = resolveRuntimeTools(deps, config);

	// External interception and internal run control have different lifetimes
	// and authority. Compose them independently through AgentHooks.
	const policyTelemetry = {
		onPolicyEvaluation: (evaluation: {
			policyId: string;
			kind: "deterministic" | "prompt" | "agent";
			status: "completed" | "failed" | "timed_out";
			durationMs: number;
		}) =>
			deps.emit({
				type: "policy_evaluation",
				...evaluation,
				status:
					evaluation.status === "timed_out" ? "failed" : evaluation.status,
				error:
					evaluation.status === "timed_out"
						? "Policy evaluation timed out"
						: undefined,
			}),
	};
	const extensionBus = new HookBus(policyTelemetry);
	const controlBus = new HookBus(policyTelemetry);
	const builtinHooks = buildBuiltinHooks({
		fileCheckpoints: deps.fileCheckpoints,
		config,
		contextWindowTokens: () =>
			resolveModelContextWindow(
				config.models,
				config.model,
				config.contextWindowTokens,
			),
		compactionSettings: deps.getCompactionSettings,
		compactContext: deps.compactContext,
		toolDefs: () => tools as unknown as Record<string, unknown>[],
		loopDetector: deps.loopDetector,
		emitEvent: (event: { type: string; [key: string]: unknown }) => {
			deps.emit(event as AgentEvent);
		},
		interventions: deps.interventions,
		progress: run.progress,
		compactionCooldown: run.compaction,
	});
	controlBus.register(runControlHooks(builtinHooks), { source: "builtin" });
	extensionBus.register(extensionHooks(builtinHooks), { source: "builtin" });
	controlBus.register(runControlHooks(deps.drainHooks()), {
		source: "queue-drain",
	});

	const extensionLayer = runner?.getHooks();
	if (extensionLayer) {
		extensionBus.register(extensionLayer, { source: "extensions" });
	}

	if (pluginHookLayer?.hooks) {
		extensionBus.register(extensionHooks(pluginHookLayer.hooks), {
			source: "plugins",
		});
		controlBus.register(runControlHooks(pluginHookLayer.hooks), {
			source: "plugins",
		});
	}

	if (config.hooks) {
		extensionBus.register(extensionHooks(config.hooks), { source: "user" });
		controlBus.register(runControlHooks(config.hooks), { source: "user" });
	}
	const external = extensionBus.toHooks();
	const control = controlBus.toHooks();

	return {
		...config,
		tools,
		hooks: {
			...extensionHooks(external),
			...runControlHooks(control),
		},
	};
}
