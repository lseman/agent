import type {
	AgentEvent,
	AgentHooks,
	Message,
	ToolCall,
} from "../../contracts/messages.ts";
import type { RunBudgetDecision } from "../../contracts/run-budget.ts";
import type { ToolExecutionEvidence } from "../../policy/execution-policy.ts";
import type { RunBudgetController } from "../../policy/run-budget.ts";
import type { PermissionPolicy } from "../../tools/permissions.ts";
import type { ToolRegistry } from "../../tools/registry.ts";

export type Emit = (event: AgentEvent) => void | Promise<void>;
export type OnPermissionRequest = (
	ctx: {
		toolName: string;
		toolCallId: string;
		args: Record<string, unknown>;
	},
	signal?: AbortSignal,
) => Promise<"allow" | "deny" | "always">;

export interface ToolBatchControllerOptions {
	registry: ToolRegistry;
	runBudget?: RunBudgetController;
	onToolEvidence?: (evidence: ToolExecutionEvidence) => void;
	toolCalls: ToolCall[];
	rawStopReason: "stop" | "length" | "error";
	toolExecution?: "parallel" | "sequential" | undefined;
	maxParallelTools?: number | undefined;
	iteration: number;
	signal?: AbortSignal | undefined;
	hooks?: AgentHooks | undefined;
	permissions?: PermissionPolicy | undefined;
	onPermissionRequest?: OnPermissionRequest | undefined;
	emit: Emit;
	/** Top-level steering admission check; nested tool composition stays owned by its running call. */
	getSteeringMessages?: (() => Promise<Message[]>) | undefined;
}

export interface PreparedToolPlan {
	prepared: ReturnType<ToolRegistry["prepare"]>;
	args: Record<string, unknown>;
	immediateContent?: string | undefined;
	immediateError: boolean;
	permissionDenied: boolean;
}
export interface ToolCallOutcome {
	message: Message;
	terminate: boolean;
	executed: boolean;
	toolCallId: string;
	nested?: ToolBatchResult;
}
export const CANCELLED_TOOL_RESULT =
	"Tool call was not executed because the operation was cancelled.";
export const STEERED_TOOL_RESULT =
	"Tool call was not executed because a new user instruction arrived. Reconsider this call using the updated instruction.";

export interface ToolBatchResult {
	steeringMessages?: Message[] | undefined;
	messages: Message[];
	terminated: boolean;
	executedToolCallIds: string[];
	permissionDenials: number;
	failedToolCalls?: number | undefined;
	budgetDenied?: RunBudgetDecision | undefined;
}
