import type { AgentHooks } from "../contracts/messages.ts";
import type { HookFailurePolicy } from "./diagnostics.ts";

export type HookEventName = keyof AgentHooks;

export interface HookRegistration {
	/** Stable identity used for diagnostics and duplicate detection. */
	id?: string | undefined;
	source?: string | undefined;
	/** Optional deadline for this handler. Timed-out handlers are skipped. */
	timeoutMs?: number | undefined;
	failurePolicy?: HookFailurePolicy | undefined;
}

export type PolicyModuleKind = "deterministic" | "prompt" | "agent";

/**
 * A named bundle of lifecycle policy. The kind describes how the host-backed
 * handlers reach their decisions; the hook bus only owns ordering, deadlines,
 * cancellation, and diagnostics.
 */
export interface PolicyModule {
	id: string;
	description: string;
	kind: PolicyModuleKind;
	hooks: AgentHooks;
	timeoutMs?: number | undefined;
	failurePolicy?: HookFailurePolicy | undefined;
	enabled?: boolean | undefined;
}

export interface PolicyEvaluation {
	policyId: string;
	kind: PolicyModuleKind;
	event: HookEventName;
	durationMs: number;
	status: "completed" | "failed" | "timed_out";
}

export interface HookBusOptions {
	onError?:
		| ((error: Error, event: HookEventName, source?: string) => void)
		| undefined;
	onPolicyEvaluation?: ((evaluation: PolicyEvaluation) => void) | undefined;
}
