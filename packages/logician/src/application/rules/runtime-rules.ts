import {
	type AgentConfig,
	RuleLoader,
	TtsrManager,
} from "../../engine/index.ts";
import {
	RuleProtocolHandler,
	type RuleStore,
} from "../../resources/rule-protocol.ts";
import type { AgentBridgeOptions } from "../types.ts";
import {
	TtsrCoordinator,
	type TtsrCoordinatorOptions,
} from "./ttsr-coordinator.ts";

/** Owns one runtime's rule discovery, matching, hooks, and resource projection. */
export class RuntimeRules {
	private readonly manager: TtsrManager;
	readonly coordinator: TtsrCoordinator;
	readonly protocol: RuleProtocolHandler;
	private readonly store: RuleStore = { rules: new Map() };
	private readonly lifetime = new AbortController();
	private readonly ready: Promise<void>;
	private closed = false;

	constructor(options: {
		cwd: string;
		trusted: boolean;
		settings?: AgentBridgeOptions["ttsr"];
		coordinator: Omit<TtsrCoordinatorOptions, "manager">;
		reportDiscoveryError: (error: unknown) => void;
		changed: () => void;
	}) {
		const settings = {
			enabled: true,
			contextMode: "discard" as const,
			interruptMode: "always" as const,
			repeatMode: "once" as const,
			repeatGap: 10,
			builtinRules: true,
			disabledRules: [] as string[],
			judge: true,
			...options.settings,
		};
		this.manager = new TtsrManager(settings);
		this.coordinator = new TtsrCoordinator({
			...options.coordinator,
			interrupt: text => {
				if (!this.closed) options.coordinator.interrupt(text);
			},
			followUp: text => {
				if (!this.closed) options.coordinator.followUp(text);
			},
			emit: event => {
				if (!this.closed) options.coordinator.emit(event);
			},
			manager: this.manager,
			judge: options.coordinator.judge
				? async args => {
						this.lifetime.signal.throwIfAborted();
						return (
							options.coordinator.judge?.({
								...args,
								signal: args.signal
									? AbortSignal.any([args.signal, this.lifetime.signal])
									: this.lifetime.signal,
							}) ?? ""
						);
					}
				: undefined,
			onJudgeError: error => {
				if (!this.closed) options.coordinator.onJudgeError?.(error);
			},
		});
		this.protocol = new RuleProtocolHandler(() => this.store);
		this.sync();
		this.ready = options.trusted
			? new RuleLoader(this.manager, settings)
					.loadAll(undefined, options.cwd)
					.then(() => {
						if (!this.closed) {
							this.sync();
							options.changed();
						}
					})
					.catch(error => {
						if (!this.closed) options.reportDiscoveryError(error);
					})
			: Promise.resolve();
	}

	async waitReady(): Promise<boolean> {
		await this.ready;
		return !this.closed;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.coordinator.newSession();
		this.lifetime.abort();
	}

	private sync(): void {
		this.store.rules.clear();
		for (const rule of this.coordinator.getRules())
			this.store.rules.set(rule.name, {
				name: rule.name,
				content: rule.content,
				path: rule.path,
				description: rule.description,
			});
	}

	createHooks(inner: AgentConfig["hooks"]): AgentConfig["hooks"] {
		return {
			...inner,
			beforeToolCall: async (context, signal) => {
				const blocked = await this.coordinator.beforeToolCall(
					context.toolCall,
					context.args,
				);
				if (blocked !== undefined) return { content: blocked, isError: true };
				return inner?.beforeToolCall?.(context, signal);
			},
			afterToolCall: async (context, signal) => {
				const result = await inner?.afterToolCall?.(context, signal);
				const reminder = this.coordinator.buildToolReminder(
					context.toolCall.id,
				);
				return reminder
					? {
							...result,
							content: `${reminder}\n\n${result?.content ?? context.result}`,
						}
					: result;
			},
			afterProviderResponse: (context, signal) => {
				this.coordinator.onAssistantResponse(context.content);
				return inner?.afterProviderResponse?.(context, signal);
			},
		};
	}
}
