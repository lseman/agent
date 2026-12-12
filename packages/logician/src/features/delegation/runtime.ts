import { AgentSession } from "../../engine/agent/agent-session.ts";
import type {
	AcceptanceLedger,
	AgentConfig,
	AgentEvent,
	LLMBackend,
	Message,
	Tool,
} from "../../engine/index.ts";
import { DelegatedAcceptance, type DelegationContract } from "./acceptance.ts";
import { DelegatedToolBudget } from "./tool-budget.ts";

export type { DelegationContract } from "./acceptance.ts";

export interface DelegationBudget {
	timeoutMs?: number;
	maxToolCalls?: number;
	toolLimits?: Record<string, number>;
}

/** Per-task input shape for the spawn_agents tool. */
export interface SpawnAgentsTask {
	task: string;
	agent?: string;
	expected_output?: string;
	success_criteria?: string[];
	max_validation_retries?: number;
	timeout_ms?: number;
	max_tool_calls?: number;
}

export interface DelegatedRunResult {
	content: string;
	messages: Message[];
	status: "completed" | "needs_input" | "blocked" | "failed" | "cancelled";
	turns: number;
	durationMs: number;
	toolCalls: number;
	toolCallsByName: Record<string, number>;
	validationAttempts: number;
	acceptance?: AcceptanceLedger;
}

function positiveInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.floor(value)
		: undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? Math.floor(value)
		: undefined;
}

export function contractFromArgs(
	args: Record<string, unknown>,
): DelegationContract {
	return {
		expectedOutput:
			typeof args.expected_output === "string" && args.expected_output.trim()
				? args.expected_output.trim()
				: undefined,
		successCriteria: Array.isArray(args.success_criteria)
			? args.success_criteria
					.map(String)
					.map(v => v.trim())
					.filter(Boolean)
			: undefined,
		maxValidationRetries: nonNegativeInt(args.max_validation_retries),
	};
}

export function budgetFromArgs(
	args: Record<string, unknown>,
	fallback: DelegationBudget,
): DelegationBudget {
	return {
		timeoutMs: positiveInt(args.timeout_ms) ?? fallback.timeoutMs,
		maxToolCalls: positiveInt(args.max_tool_calls) ?? fallback.maxToolCalls,
		toolLimits: fallback.toolLimits,
	};
}

export const DELEGATION_CONTRACT_PROPERTIES = {
	expected_output: {
		type: "string",
		description: "Concrete shape and contents required in the final result.",
	},
	success_criteria: {
		type: "array",
		items: { type: "string" },
		description: "Criteria the subagent must explicitly satisfy with evidence.",
	},
	max_validation_retries: {
		type: "integer",
		minimum: 0,
		maximum: 5,
		description:
			"Correction attempts after contract validation fails (default: 2).",
	},
	timeout_ms: {
		type: "integer",
		minimum: 1000,
		description: "Whole-task deadline including tools and validation retries.",
	},
	max_tool_calls: {
		type: "integer",
		minimum: 1,
		description: "Maximum total tool calls allowed for this delegated task.",
	},
} as const;

function combineSignal(
	parent: AbortSignal | undefined,
	timeoutMs?: number,
): AbortSignal | undefined {
	const timeout = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
	if (parent && timeout) return AbortSignal.any([parent, timeout]);
	return parent ?? timeout;
}

export async function runDelegatedAgent(params: {
	task: string;
	config: AgentConfig;
	backend: LLMBackend;
	tools: Tool[];
	maxIterations: number;
	signal?: AbortSignal;
	contract?: DelegationContract;
	budget?: DelegationBudget;
	onEvent: (event: AgentEvent) => void;
}): Promise<DelegatedRunResult> {
	const startedAt = Date.now();
	const accounting = new DelegatedToolBudget(params.budget);
	const contract = params.contract ?? {};
	const acceptance = new DelegatedAcceptance(
		params.task,
		contract,
		params.config.acceptance,
	);
	const signal = combineSignal(params.signal, params.budget?.timeoutMs);
	const tools = accounting.wrap(params.tools);
	let status: DelegatedRunResult["status"] = "completed";
	let turns = 0;

	let messages: Message[] = [];
	let prompt = acceptance.initialPrompt;
	const session = new AgentSession({
		config: {
			...params.config,
			tools,
			// Explicit command checks belong to the host controller, not Auto policies.
			acceptance: params.config.acceptance
				? { ...params.config.acceptance, verify: [] }
				: undefined,
			onEvent: event => {
				if (event.type === "turn_start") turns++;
				if (event.type === "agent_end" && event.status) status = event.status;

				params.onEvent(event);
			},
		},
		backend: params.backend,
		cwd: params.config.cwd,
		maxIterations: params.maxIterations,
	});
	const maxAttempts = acceptance.maxAttempts;
	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		const remainingIterations = Math.max(1, params.maxIterations - turns);
		session.configure({ maxIterations: remainingIterations });
		try {
			await session.prompt(prompt, { signal });
		} catch (error) {
			if (!signal?.aborted) throw error;
			status = "cancelled";
		}
		messages = session.messages;
		if (
			signal?.aborted ||
			["cancelled", "blocked", "needs_input"].includes(status)
		)
			break;
		const passed = await acceptance.verify({
			cwd: params.config.cwd,
			signal,
			emit: params.onEvent,
		});
		if (signal?.aborted) {
			status = "cancelled";
			break;
		}
		if (passed) break;
		status = "failed";
		if (attempt + 1 >= maxAttempts || turns >= params.maxIterations) break;
		prompt = acceptance.repairPrompt();
	}

	const final = [...messages]
		.reverse()
		.find(message => message.role === "assistant" && message.content?.trim());
	const raw = final?.content?.trim() || "(subagent produced no final message)";
	const metrics = accounting.snapshot();
	if (metrics.violation) status = "failed";
	return {
		content: raw,
		messages,
		status,
		turns,
		durationMs: Date.now() - startedAt,
		toolCalls: metrics.toolCalls,
		toolCallsByName: metrics.toolCallsByName,
		...acceptance.snapshot(),
	};
}
