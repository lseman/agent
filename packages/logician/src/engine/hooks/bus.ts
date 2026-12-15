// ── Typed hook bus ─────────────────────────────────────────────────────────
// Unifies the single-handler contract hooks into one multi-handler bus with
// per-event reducer semantics, mirroring pi's hook design
// Multiple extensions register handlers for the
// same event and compose deterministically:
//
//   beforeToolCall   → early-block: first {content} short-circuits; {args}
//                      rewrites thread to later handlers.
//   afterToolCall    → patch-accumulate: each handler sees the prior patch;
//                      later non-undefined fields win.
//   prepareNextTurn  → transform: messages thread through all handlers.
//   shouldStopAfterTurn → first-true wins.
//
// The bus emits a single `AgentHooks` via `toHooks()`, so the runner still
// calls one handler per event. Handlers can be scoped with source metadata so
// a failing extension is identifiable; a thrown handler is skipped and
// reported via `onError` rather than aborting the chain.

import type {
	AfterProviderResponseContext,
	AfterToolCallContext,
	AfterToolCallResult,
	AgentHooks,
	BeforeAgentStartContext,
	BeforeAgentStartResult,
	BeforeCompactContext,
	BeforeCompactResult,
	BeforeProviderPayloadContext,
	BeforeProviderPayloadResult,
	BeforeProviderRequestContext,
	BeforeProviderRequestResult,
	BeforeToolCallContext,
	BeforeToolCallResult,
	GetFollowUpMessagesContext,
	GetSteeringMessagesContext,
	GetToolChoiceContext,
	Message,
	PrepareNextTurnContext,
	PrepareNextTurnResult,
	ShouldStopAfterTurnContext,
	ToolChoiceDirective,
	TransformContext,
	TransformContextResult,
} from "../contracts/messages.ts";
import { CancellationError } from "../lifecycle/cancellation-scope.ts";

import { HookPolicyError } from "./diagnostics.ts";
import { invokeHook } from "./invoke.ts";

import { type HookEntry, HookRegistry } from "./registry.ts";
import type {
	HookBusOptions,
	HookEventName,
	HookRegistration,
	PolicyEvaluation,
	PolicyModule,
} from "./types.ts";

export type {
	HookBusOptions,
	HookEventName,
	HookRegistration,
	PolicyEvaluation,
	PolicyModule,
	PolicyModuleKind,
} from "./types.ts";

export class HookBus {
	private readonly registry = new HookRegistry();

	private onError?: HookBusOptions["onError"] | undefined;
	private onPolicyEvaluation?: HookBusOptions["onPolicyEvaluation"] | undefined;

	constructor(options: HookBusOptions = {}) {
		this.onError = options.onError;
		this.onPolicyEvaluation = options.onPolicyEvaluation;
	}

	on<E extends HookEventName>(
		event: E,
		handler: NonNullable<AgentHooks[E]>,
		registration: HookRegistration = {},
	): () => void {
		return this.registry.on(event, handler, registration);
	}

	registerPolicy(policy: PolicyModule): () => void {
		if (policy.enabled === false) return () => {};
		return this.registry.register(
			policy.hooks,
			{
				id: policy.id,
				source: policy.id,
				timeoutMs: policy.timeoutMs,
				failurePolicy: policy.failurePolicy,
			},
			{ id: policy.id, kind: policy.kind },
		);
	}

	register(hooks: AgentHooks, registration: HookRegistration = {}): () => void {
		return this.registry.register(hooks, registration);
	}

	// Single composed AgentHooks for the runner. Each event runs its
	// reducer over all registered handlers.
	toHooks(): AgentHooks {
		return {
			beforeAgentStart: (ctx, signal) => this.runAgentStart(ctx, signal),
			beforeToolCall: (ctx, signal) => this.runBefore(ctx, signal),
			afterToolCall: (ctx, signal) => this.runAfter(ctx, signal),
			prepareNextTurn: (ctx, signal) => this.runPrepare(ctx, signal),
			transformContext: (ctx, signal) => this.runTransform(ctx, signal),
			beforeProviderRequest: (ctx, signal) =>
				this.runProviderRequest(ctx, signal),
			beforeProviderPayload: (ctx, signal) =>
				this.runProviderPayload(ctx, signal),
			afterProviderResponse: (ctx, signal) =>
				this.runAfterProvider(ctx, signal),
			shouldStopAfterTurn: (ctx, signal) => this.runStop(ctx, signal),
			getSteeringMessages: (ctx, signal) => this.runSteering(ctx, signal),
			getToolChoice: (ctx, signal) => this.runToolChoice(ctx, signal),
			getFollowUpMessages: (ctx, signal) => this.runFollowUp(ctx, signal),
			beforeCompact: (ctx, signal) => this.runCompact(ctx, signal),
		};
	}

	// ── Reducers ───────────────────────────────────────────────────────────
	private async runAgentStart(
		ctx: BeforeAgentStartContext,
		signal?: AbortSignal,
	): Promise<BeforeAgentStartResult | undefined> {
		let messages = ctx.messages;
		const additions: typeof messages = [];
		let systemPrompt = ctx.systemPrompt;
		let changed = false;
		for (const entry of this.registry.entries("beforeAgentStart")) {
			const { handler } = entry;
			const result = await this.guard(
				scopedSignal =>
					handler({ ...ctx, messages, systemPrompt }, scopedSignal),
				"beforeAgentStart",
				entry,
				signal,
			);
			if (result?.messages) {
				additions.push(...result.messages);
				messages = [...messages, ...result.messages];
				changed = true;
			}
			if (result?.systemPrompt !== undefined) {
				systemPrompt = result.systemPrompt;
				changed = true;
			}
		}
		return changed ? { messages: additions, systemPrompt } : undefined;
	}

	private async runBefore(
		ctx: BeforeToolCallContext,
		signal?: AbortSignal,
	): Promise<BeforeToolCallResult | undefined> {
		if (!this.registry.hasHandlers("beforeToolCall")) return undefined;
		let current = ctx;
		let rewritten: Record<string, unknown> | undefined;
		for (const entry of this.registry.entries("beforeToolCall")) {
			const { handler } = entry;
			const r = await this.guard(
				async scopedSignal => {
					try {
						return await handler(current, scopedSignal);
					} catch (error) {
						if (error instanceof HookPolicyError)
							return { content: error.message, isError: true };
						throw error;
					}
				},
				"beforeToolCall",
				entry,
				signal,
			);
			if (!r) continue;
			// A content result short-circuits: tool is not run.
			if (r.content !== undefined) {
				return rewritten ? { ...r, args: r.args ?? rewritten } : r;
			}
			if (r.args !== undefined) {
				rewritten = r.args;
				current = { ...current, args: r.args };
			}
		}
		return rewritten ? { args: rewritten } : undefined;
	}

	private async runAfter(
		ctx: AfterToolCallContext,
		signal?: AbortSignal,
	): Promise<AfterToolCallResult | undefined> {
		if (!this.registry.hasHandlers("afterToolCall")) return undefined;
		let current = ctx;
		let modified = false;
		let terminate = false;
		for (const entry of this.registry.entries("afterToolCall")) {
			const { handler } = entry;
			const r = await this.guard(
				scopedSignal => handler(current, scopedSignal),
				"afterToolCall",
				entry,
				signal,
			);
			if (!r) continue;
			// terminate from ANY handler wins; the loop applies its
			// all-tools-in-batch gate.
			terminate = terminate || r.terminate === true;
			current = {
				...current,
				result: r.content ?? current.result,
				isError: r.isError ?? current.isError,
			};
			modified = true;
		}
		return modified
			? { content: current.result, isError: current.isError, terminate }
			: undefined;
	}

	private async runPrepare(
		ctx: PrepareNextTurnContext,
		signal?: AbortSignal,
	): Promise<PrepareNextTurnResult | undefined> {
		if (!this.registry.hasHandlers("prepareNextTurn")) return undefined;
		let messages = ctx.messages;
		let compacted = false;
		for (const entry of this.registry.entries("prepareNextTurn")) {
			const { handler } = entry;
			const r = await this.guard(
				scopedSignal => handler({ ...ctx, messages }, scopedSignal),
				"prepareNextTurn",
				entry,
				signal,
			);
			if (r?.messages) {
				messages = r.messages;
				compacted ||= r.compacted === true;
			}
		}
		return messages === ctx.messages && !compacted
			? undefined
			: { messages, ...(compacted ? { compacted: true } : {}) };
	}

	private async runTransform(
		ctx: TransformContext,
		signal?: AbortSignal,
	): Promise<TransformContextResult | undefined> {
		if (!this.registry.hasHandlers("transformContext")) return undefined;
		let messages = ctx.messages;
		for (const entry of this.registry.entries("transformContext")) {
			const { handler } = entry;
			const r = await this.guard(
				scopedSignal => handler({ ...ctx, messages }, scopedSignal),
				"transformContext",
				entry,
				signal,
			);
			if (r?.messages) messages = r.messages;
		}
		return messages === ctx.messages ? undefined : { messages };
	}

	private async runProviderRequest(
		ctx: BeforeProviderRequestContext,
		signal?: AbortSignal,
	): Promise<BeforeProviderRequestResult | undefined> {
		if (!this.registry.hasHandlers("beforeProviderRequest")) return undefined;
		const collectedHeaders: Record<string, string | undefined> = {};
		let timeoutMs: number | undefined;
		let maxRetries: number | undefined;
		let cacheRetention: string | undefined;
		let metadata: Record<string, unknown> | undefined;
		let transport: string | undefined;
		for (const entry of this.registry.entries("beforeProviderRequest")) {
			const { handler } = entry;
			const r = await this.guard(
				scopedSignal => handler(ctx, scopedSignal),
				"beforeProviderRequest",
				entry,
				signal,
			);
			if (!r) continue;
			if (r.headers) {
				for (const [k, v] of Object.entries(r.headers)) {
					collectedHeaders[k] = v;
				}
			}
			if (r.timeoutMs !== undefined) timeoutMs = r.timeoutMs;
			if (r.maxRetries !== undefined) maxRetries = r.maxRetries;
			if (r.cacheRetention !== undefined) cacheRetention = r.cacheRetention;
			if (r.metadata !== undefined)
				metadata = { ...(metadata ?? {}), ...r.metadata };
			if (r.transport !== undefined) transport = r.transport;
		}
		return Object.keys(collectedHeaders).length ||
			timeoutMs !== undefined ||
			maxRetries !== undefined ||
			cacheRetention !== undefined ||
			metadata !== undefined ||
			transport !== undefined
			? {
					headers: collectedHeaders,
					timeoutMs,
					maxRetries,
					cacheRetention,
					metadata,
					transport,
				}
			: undefined;
	}

	private async runProviderPayload(
		ctx: BeforeProviderPayloadContext,
		signal?: AbortSignal,
	): Promise<BeforeProviderPayloadResult | undefined> {
		if (!this.registry.hasHandlers("beforeProviderPayload")) return undefined;
		let payload = ctx.payload;
		for (const entry of this.registry.entries("beforeProviderPayload")) {
			const { handler } = entry;
			const r = await this.guard(
				scopedSignal => handler({ ...ctx, payload }, scopedSignal),
				"beforeProviderPayload",
				entry,
				signal,
			);
			if (r?.payload) payload = r.payload;
		}
		return payload === ctx.payload ? undefined : { payload };
	}

	private async runAfterProvider(
		ctx: AfterProviderResponseContext,
		signal?: AbortSignal,
	): Promise<void> {
		for (const entry of this.registry.entries("afterProviderResponse")) {
			const { handler } = entry;
			await this.guard(
				scopedSignal => handler(ctx, scopedSignal),
				"afterProviderResponse",
				entry,
				signal,
			);
		}
	}

	private async runStop(
		ctx: ShouldStopAfterTurnContext,
		signal?: AbortSignal,
	): Promise<boolean | undefined> {
		for (const entry of this.registry.entries("shouldStopAfterTurn")) {
			const { handler } = entry;
			const r = await this.guard(
				scopedSignal => handler(ctx, scopedSignal),
				"shouldStopAfterTurn",
				entry,
				signal,
			);
			if (r === true) return true;
		}
		return undefined;
	}

	private async runSteering(
		ctx: GetSteeringMessagesContext,
		signal?: AbortSignal,
	): Promise<Message[] | undefined> {
		const out: Message[] = [];
		for (const entry of this.registry.entries("getSteeringMessages")) {
			const { handler } = entry;
			const r = await this.guard(
				scopedSignal =>
					handler(
						{ ...ctx, messages: [...ctx.messages, ...out] },
						scopedSignal,
					),
				"getSteeringMessages",
				entry,
				signal,
			);
			if (r?.length) out.push(...r);
		}
		return out.length ? out : undefined;
	}

	private async runToolChoice(
		ctx: GetToolChoiceContext,
		signal?: AbortSignal,
	): Promise<ToolChoiceDirective | undefined> {
		let choice: ToolChoiceDirective | undefined;
		for (const entry of this.registry.entries("getToolChoice")) {
			const { handler } = entry;
			const result = await this.guard(
				scopedSignal => handler(ctx, scopedSignal),
				"getToolChoice",
				entry,
				signal,
			);
			if (result !== undefined) choice = result;
		}
		return choice;
	}

	private async runFollowUp(
		ctx: GetFollowUpMessagesContext,
		signal?: AbortSignal,
	): Promise<Message[] | undefined> {
		const out: Message[] = [];
		for (const entry of this.registry.entries("getFollowUpMessages")) {
			const { handler } = entry;
			const r = await this.guard(
				scopedSignal =>
					handler(
						{
							...ctx,
							messages: [...ctx.messages, ...out],
						},
						scopedSignal,
					),
				"getFollowUpMessages",
				entry,
				signal,
			);
			if (r?.length) out.push(...r);
		}
		return out.length ? out : undefined;
	}

	private async runCompact(
		ctx: BeforeCompactContext,
		signal?: AbortSignal,
	): Promise<BeforeCompactResult | undefined> {
		let summary: string | undefined;
		for (const entry of this.registry.entries("beforeCompact")) {
			const { handler } = entry;
			const result = await this.guard(
				scopedSignal => handler(ctx, scopedSignal),
				"beforeCompact",
				entry,
				signal,
			);
			if (result?.cancel) return { cancel: true };
			if (result?.summary !== undefined) summary = result.summary;
		}
		return summary === undefined ? undefined : { summary };
	}

	// ── Internals ──────────────────────────────────────────────────────────

	// Runs a handler scoped to the parent abort signal; a thrown handler is
	// caught, reported via onError, and skipped rather than aborting the chain.
	private async guard<T>(
		fn: (signal: AbortSignal) => T | Promise<T>,
		event: HookEventName,
		entry: HookEntry<unknown>,
		parentSignal?: AbortSignal,
	): Promise<T | undefined> {
		if (!this.registry.contains(entry)) return undefined;
		const { id, source } = entry;
		const started = performance.now();
		let status: PolicyEvaluation["status"] = "completed";
		try {
			return await invokeHook(
				{
					id,
					event,
					source,
					timeoutMs: entry.timeoutMs,
					failurePolicy: entry.failurePolicy,
				},
				fn,
				parentSignal,
				error => {
					status =
						error instanceof CancellationError && error.kind === "timeout"
							? "timed_out"
							: "failed";
					this.onError?.(error, event, source);
				},
			);
		} catch (error) {
			if (parentSignal?.aborted) return undefined;
			if (event === "beforeToolCall" && error instanceof HookPolicyError)
				return { content: error.message, isError: true } as T;
			throw error;
		} finally {
			if (entry.policy)
				this.onPolicyEvaluation?.({
					policyId: entry.policy.id,
					kind: entry.policy.kind,
					event,
					durationMs: performance.now() - started,
					status,
				});
		}
	}
}
