import {
	CancellationError,
	CancellationScope,
} from "../lifecycle/cancellation-scope.ts";
import {
	type HookFailurePolicy,
	HookPolicyError,
	hookDiagnostics,
} from "./diagnostics.ts";

export interface HookInvocation {
	id: string;
	event: string;
	source?: string | undefined;
	timeoutMs?: number | undefined;
	failurePolicy?: HookFailurePolicy | undefined;
}

/** Deadlines bound waiting; cooperative in-process hooks must honor the signal. */
export async function invokeHook<T>(
	entry: HookInvocation,
	work: (signal: AbortSignal) => T | Promise<T>,
	parent?: AbortSignal,
	onError?: (error: Error) => void,
): Promise<T | undefined> {
	parent?.throwIfAborted();
	if (!hookDiagnostics.isEnabled(entry.id)) return undefined;
	const started = performance.now();
	let scope: CancellationScope | undefined;
	try {
		scope = new CancellationScope({
			operation: `hook ${entry.id}`,
			parent,
			timeoutMs: entry.timeoutMs,
		});
		const result = await scope.run(
			signal => {
				let detach = () => {};
				const cancelled = new Promise<never>((_resolve, reject) => {
					const onAbort = () => reject(signal.reason);
					signal.addEventListener("abort", onAbort, { once: true });
					detach = () => signal.removeEventListener("abort", onAbort);
				});
				// Invoke synchronously so cancellation-aware handlers install listeners before returning.
				let pending: Promise<T>;
				try {
					pending = Promise.resolve(work(signal));
				} catch (error) {
					pending = Promise.reject(error);
				}
				return Promise.race([pending, cancelled]).finally(detach);
			},
			{ rejectOnAbort: false },
		);
		hookDiagnostics.record(entry.id, {
			status: "completed",
			durationMs: performance.now() - started,
			...summarizeHookResult(result),
		});
		return result;
	} catch (error) {
		hookDiagnostics.record(entry.id, {
			status: parent?.aborted
				? "cancelled"
				: scope?.signal.reason instanceof CancellationError &&
						scope.signal.reason.kind === "timeout"
					? "timed_out"
					: "failed",
			durationMs: performance.now() - started,
		});
		if (parent?.aborted) throw parent.reason;
		if (error instanceof HookPolicyError) throw error;
		onError?.(error instanceof Error ? error : new Error(String(error)));
		if (entry.failurePolicy === "block")
			throw new HookPolicyError(entry.id, { cause: error });
		return undefined;
	}
}

function summarizeHookResult(
	result: unknown,
): Pick<
	NonNullable<import("./diagnostics.ts").HookDiagnostic["last"]>,
	"decision" | "changedKeys" | "contextChars"
> {
	if (!result || typeof result !== "object") return {};
	const value = result as Record<string, unknown>;
	const args = value.args ?? value.updated_input;
	const context = value.additionalContext ?? value.additional_contexts;
	return {
		decision: classifyDecision(value, args),
		changedKeys:
			args && typeof args === "object" ? Object.keys(args) : undefined,
		contextChars:
			typeof context === "string"
				? context.length
				: Array.isArray(context)
					? context.reduce(
							(n, item) => n + (typeof item === "string" ? item.length : 0),
							0,
						)
					: undefined,
	};
}

function classifyDecision(value: Record<string, unknown>, args: unknown) {
	if (
		value.block === true ||
		value.decision === "block" ||
		value.permission_decision === "deny"
	)
		return "block";
	if (value.terminate === true) return "terminate";
	if (typeof value.content === "string") return "replace";
	if (value.permission_decision === "ask") return "ask";
	if (args && typeof args === "object") return "rewrite";
	if (value.permission_decision === "allow" || value.decision === "approve")
		return "allow";
	if (value.messages || value.systemPrompt !== undefined) return "context";
	if (
		value.headers ||
		value.metadata ||
		value.timeoutMs !== undefined ||
		value.maxRetries !== undefined ||
		value.transport ||
		value.cacheRetention
	)
		return "request";
	if (typeof value.isError === "boolean") return "patch";
	return undefined;
}
