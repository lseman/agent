import type {
	CompactionMode,
	CompactionSettings,
} from "../context/compaction/engine/index.ts";
import {
	compactToFit,
	estimateCompactionTokens,
	toMessages,
} from "../context/compaction/engine/index.ts";
import {
	runCompaction,
	shouldAutoCompact,
} from "../context/compaction/orchestration/session-compaction.ts";
import type { AgentConfig } from "../contracts/config.ts";
import type {
	BeforeCompactContext,
	BeforeCompactResult,
	CompactableMessage,
	Message,
} from "../contracts/messages.ts";
import { runCancellableHook } from "../execution/hooks.ts";
import type { ExtensionRunner } from "../extensions/runner.ts";
import { KEEP_RECENT_WINDOW_SHARE } from "../hooks/defaults/builtin-hooks.ts";
import type { LLMBackend } from "../providers/backend.ts";
import { resolveTokenEncoding } from "../providers/messages.ts";
export type CompactionReason = "auto" | "manual";
export interface CompactionCompletion {
	reason: CompactionReason;
	changed: boolean;
	summary?: string | undefined;
}

export interface SessionCompactorDependencies {
	backend: () => LLMBackend;
	history: () => Message[];
	/** Current history revision (history reads are clones, not identities). */
	historyRevision: () => number;
	/** Replace history only if it is still at `expectedRevision`. */
	commitHistory: (expectedRevision: number, replacement: Message[]) => boolean;
	config: () => Readonly<AgentConfig>;
	identity: () => { sessionId: string; cwd: string };
	extensionRunner: () => ExtensionRunner | undefined;
	beforeCompact: (
		context: BeforeCompactContext,
		signal?: AbortSignal,
	) => Promise<BeforeCompactResult | undefined>;
	afterCompact: (
		completion: CompactionCompletion,
		signal?: AbortSignal,
	) => Promise<void>;
	persistCompaction: (
		summary: string,
		tokensBefore: number,
		firstKeptEntryId?: string,
		snapcompact?: Record<string, unknown>,
	) => void;
	estimateTokens: () => Promise<number>;
	/**
	 * The active model's context window (per-model `contextWindow`, else the
	 * config's `contextWindowTokens`). Used whenever the compaction settings
	 * don't pin their own `contextWindow`.
	 */
	contextWindowTokens: () => number | undefined;
	emit: (event: {
		type: "compaction";
		reason: CompactionReason;
		tokensBefore?: number | undefined;
		tokensAfter?: number | undefined;
	}) => void;
}

/** Last-resort window when neither the settings nor the config name one. */
const FALLBACK_CONTEXT_WINDOW = 128_000;

const DEFAULT_SETTINGS: CompactionSettings = {
	enabled: false,
	reserveTokens: 16_384,
	keepRecentTokens: 20_000,
};

/**
 * Owns the complete session-level compaction transaction: policy, hooks,
 * extensions, optimistic history commit, persistence, and outcome events.
 */
export class SessionCompactor {
	private settings: CompactionSettings = { ...DEFAULT_SETTINGS };

	constructor(private readonly dependencies: SessionCompactorDependencies) {}

	get enabled(): boolean {
		return this.settings.enabled;
	}

	/** Current settings, for components that mirror the compaction mode. */
	get currentSettings(): Readonly<CompactionSettings> {
		return this.settings;
	}

	get contextWindow(): number {
		return (
			this.settings.contextWindow ??
			this.dependencies.contextWindowTokens() ??
			FALLBACK_CONTEXT_WINDOW
		);
	}

	configure(settings: Partial<CompactionSettings>): void {
		this.settings = { ...this.settings, ...settings };
	}

	enable(enabled: boolean): void {
		this.settings = { ...this.settings, enabled };
	}

	shouldCompact(
		messages: Message[] = this.dependencies.history(),
	): Promise<boolean> {
		return shouldAutoCompact(
			{ ...this.settings, contextWindow: this.contextWindow },
			messages,
			resolveTokenEncoding(this.dependencies.backend().model),
		);
	}

	async recordCompaction(
		messages: Message[],
		tokensBefore: Promise<number>,
	): Promise<void> {
		const summaryMessage = messages.find(
			message => String(message.role) === "compactionSummary",
		) as (Message & { snapcompact?: Record<string, unknown> }) | undefined;
		const summary = summaryMessage?.content;
		if (typeof summary !== "string" || !summary.trim()) return;
		const firstKeptEntryId = messages
			.map(message => message as Message & { entryId?: string })
			.find(
				message =>
					String(message.role) !== "compactionSummary" && message.entryId,
			)?.entryId;
		this.dependencies.persistCompaction(
			summary,
			await tokensBefore,
			firstKeptEntryId,
			summaryMessage?.snapcompact,
		);
	}

	/** Loop-triggered compaction shares session settings and lifecycle without
	 * committing the session's pre-run history over the live loop context. */
	async compactDuringRun(
		messages: CompactableMessage[],
		options: Parameters<typeof compactToFit>[1],
		signal?: AbortSignal,
	): ReturnType<typeof compactToFit> {
		const { summarize, remoteSummarizer } = options;
		let completion: CompactionCompletion = { reason: "auto", changed: false };
		const tokensBefore = estimateCompactionTokens(messages);
		const unchanged = {
			messages,
			tokensBefore,
			tokensAfter: tokensBefore,
			changed: false,
		};
		if (signal?.aborted) return unchanged;
		let compactedResult = unchanged;
		const identity = this.dependencies.identity();
		const runner = this.dependencies.extensionRunner();
		try {
			const before = await runCancellableHook(
				"session before compact",
				signal,
				hookSignal =>
					this.dependencies.beforeCompact(
						{
							messages: toMessages(messages),
							tokensBefore,
							reason: "auto",
						},
						hookSignal,
					),
			);
			if (signal?.aborted || before?.cancel)
				return {
					messages,
					tokensBefore,
					tokensAfter: tokensBefore,
					changed: false,
				};
			await runCancellableHook("compaction extension", signal, () =>
				runner?.emit({
					type: "session_before_compact",
					context: {
						...identity,
						reason: "auto",
						tokensBefore,
						messages: [...messages],
					},
				}),
			);
			if (signal?.aborted) return unchanged;
			const settings = {
				...this.settings,
				contextWindow: this.contextWindow,
				keepRecentTokens: Math.min(
					this.settings.keepRecentTokens,
					Math.floor(this.contextWindow * KEEP_RECENT_WINDOW_SHARE),
				),
				...options.settings,
			};
			if (settings.mode === "snapcompact")
				settings.frameOptions = {
					...settings.frameOptions,
					provider:
						settings.frameOptions?.provider ?? this.dependencies.config().model,
				};
			const summary = before?.summary;
			const result = await runCancellableHook(
				"session compaction engine",
				signal,
				() =>
					compactToFit(messages, {
						...options,
						settings,
						summarize: summarize
							? async block => {
									signal?.throwIfAborted();
									const value = await summarize(block);
									signal?.throwIfAborted();
									return value;
								}
							: undefined,
						...(remoteSummarizer
							? {
									remoteSummarizer: async (block: CompactableMessage[]) => {
										signal?.throwIfAborted();
										const value = await remoteSummarizer(block);
										signal?.throwIfAborted();
										return value;
									},
								}
							: {}),
						...(summary !== undefined
							? { summarize: async () => summary }
							: {}),
					}),
			);
			if (!result || signal?.aborted) return unchanged;
			completion = {
				reason: "auto",
				changed: result.changed,
				summary:
					toMessages(result.messages).find(
						message => String(message.role) === "compactionSummary",
					)?.content ?? undefined,
			};
			if (result.changed)
				await runCancellableHook("compaction extension", signal, () =>
					runner?.emit({
						type: "session_compact",
						context: {
							...identity,
							reason: "auto",
							tokensBefore,
							tokensAfter: result.tokensAfter,
							changed: true,
							messages: result.messages,
						},
					}),
				);
			compactedResult = result;
		} finally {
			if (!signal?.aborted)
				await runCancellableHook("session after compact", signal, hookSignal =>
					this.dependencies.afterCompact(completion, hookSignal),
				);
		}
		return signal?.aborted ? unchanged : compactedResult;
	}

	async compact(
		reason: CompactionReason,
		force: boolean,
		mode?: CompactionMode,
	): Promise<number> {
		const revision = this.dependencies.historyRevision();
		const messages = this.dependencies.history();
		// Below threshold: nothing happens, so nothing is announced — no
		// compaction events, no Pre/PostCompact hooks.
		if (!force && !(await this.shouldCompact(messages))) return 0;
		this.dependencies.emit({ type: "compaction", reason });
		let completion: CompactionCompletion = { reason, changed: false };
		let postCompactEmitted = false;
		const emitPostCompact = async (): Promise<void> => {
			if (postCompactEmitted) return;
			postCompactEmitted = true;
			await this.dependencies.afterCompact(completion);
		};
		const finishUnchanged = async (tokensBefore: number): Promise<number> => {
			await emitPostCompact();
			this.dependencies.emit({
				type: "compaction",
				reason,
				tokensBefore,
				tokensAfter: tokensBefore,
			});
			return 0;
		};

		try {
			const before = await this.dependencies.estimateTokens();

			const preResult = await this.dependencies.beforeCompact({
				messages,
				tokensBefore: before,
				reason,
			});
			if (preResult?.cancel) return await finishUnchanged(before);

			const identity = this.dependencies.identity();
			await this.dependencies.extensionRunner()?.emit({
				type: "session_before_compact",
				context: {
					...identity,
					reason,
					tokensBefore: before,
					messages: [...messages],
				},
			});

			const config = this.dependencies.config();
			// A caller-supplied mode wins; otherwise the configured mode
			// (runCompaction defaults to "auto" when neither is set).
			const effectiveMode: CompactionMode | "remote" | undefined =
				mode ?? this.settings.mode;
			// Auto-derive the vision-model provider hint from the live model
			// unless explicitly configured — otherwise PROVIDER_COLS tuning is
			// unreachable.
			const frameOptions =
				effectiveMode === "snapcompact"
					? {
							...this.settings.frameOptions,
							provider: this.settings.frameOptions?.provider ?? config.model,
						}
					: undefined;
			const result = await runCompaction(
				this.dependencies.backend(),
				messages,
				before,
				{
					reason,
					presetSummary: preResult?.summary,
					temperature: config.temperature,
					maxTokens: config.maxTokens,
					mode: effectiveMode,
					// A configured tail larger than a share of the window would
					// leave nothing to cut on small-window models.
					keepRecentTokens: Math.min(
						this.settings.keepRecentTokens,
						Math.floor(this.contextWindow * KEEP_RECENT_WINDOW_SHARE),
					),
					...(frameOptions ? { frameOptions } : {}),
				},
			);

			if (
				!result.changed ||
				result.tokensAfter >= before ||
				!this.dependencies.commitHistory(revision, toMessages(result.messages))
			) {
				return await finishUnchanged(before);
			}

			completion = {
				reason,
				changed: true,
				summary:
					toMessages(result.messages).find(
						message => String(message.role) === "compactionSummary",
					)?.content ?? undefined,
			};
			await this.recordCompaction(
				toMessages(result.messages),
				Promise.resolve(before),
			);
			await emitPostCompact();
			await this.dependencies.extensionRunner()?.emit({
				type: "session_compact",
				context: {
					...identity,
					reason,
					tokensBefore: before,
					tokensAfter: result.tokensAfter,
					changed: true,
					messages: [...result.messages],
				},
			});
			this.dependencies.emit({
				type: "compaction",
				reason,
				tokensBefore: before,
				tokensAfter: result.tokensAfter,
			});
			return before - result.tokensAfter;
		} finally {
			// Hook cleanup is guaranteed even when the backend or an extension fails.
			await emitPostCompact();
		}
	}
}
