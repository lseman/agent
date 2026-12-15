// ── Extension runner ─────────────────────────────────────────────────────────
// Loads and executes extensions, collecting registered tools and commands.
// Wires extension event handlers into the agent runner via the hook bus.
// Exposes both an untyped EventBus for cross-extension messaging and a
// structured typed event bus for agent lifecycle events.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionHooks } from "../hooks/contracts.ts";
import { HookPolicyError, hookDiagnostics } from "../hooks/diagnostics.ts";
import { invokeHook } from "../hooks/invoke.ts";
import { createExtensionContext } from "./context.ts";
import { createEventBus, type EventBus } from "./event-bus.ts";
import { reduceExtensionResult } from "./reducers.ts";
import { createExtensionState } from "./state.ts";
import type {
	ExtensionAPI,
	ExtensionCommandResult,
	ExtensionContext,
	ExtensionDefinition,
	ExtensionEvent,
	ExtensionEventType,
	ExtensionHookOptions,
	ExtensionState,
	RegisteredCommand,
	RegisteredTool,
} from "./types.ts";

const extensionRequire = createRequire(import.meta.url);

// ============================================================================
// No-op UI (for headless/non-TUI contexts)
// ============================================================================

const noopUI = {
	notify: (_msg: string, _type?: string) => {},
	confirm: async () => false,
	input: async () => undefined,
	select: async () => undefined,
};

// ============================================================================
// State wrapper
// ============================================================================

function createStateWrapper(extId: string): ExtensionState {
	const db = createExtensionState(extId);
	return {
		get: async <T>(key: string): Promise<T | undefined> => {
			const raw = db.get(key);
			if (raw === null) return undefined;
			try {
				return JSON.parse(raw) as T;
			} catch (_e: unknown) {
				return raw as unknown as T;
			}
		},
		set: async (key: string, value: unknown): Promise<void> => {
			const serialized = JSON.stringify(value);
			if (serialized === undefined) {
				throw new TypeError("Extension state values must be JSON serializable");
			}
			db.set(key, serialized);
		},
		delete: async (key: string): Promise<void> => {
			db.delete(key);
		},
		keys: async (): Promise<string[]> => {
			return db.keys();
		},
	};
}

// ============================================================================
// Extension Runner
// ============================================================================

export interface ExtensionRunnerOptions {
	sessionId: string;
	cwd: string;
	notify?:
		| ((message: string, type?: "info" | "warning" | "error") => void)
		| undefined;
}

interface HandlerEntry {
	toolName?: string | undefined;
	handler: (event: ExtensionEvent, ctx: ExtensionContext) => unknown;
	registration: import("../hooks/invoke.ts").HookInvocation;
	unregister: () => void;
	ctx: ExtensionContext;
	source: symbol;
}

export class ExtensionRunner {
	private generation = 0;
	private nextHandler = 0;
	private handlers = new Map<ExtensionEventType, HandlerEntry[]>();
	private tools: Array<{ tool: RegisteredTool; source: symbol }> = [];
	private commands: Array<{ command: RegisteredCommand; source: symbol }> = [];
	private extensions: Array<{
		def: ExtensionDefinition;
		unload?: (() => void) | undefined;
	}> = [];
	private eventBus: EventBus;
	/** Shared context for extension event handlers */
	private extContext: ReturnType<typeof createExtensionContext>;

	constructor(private readonly options: ExtensionRunnerOptions) {
		this.eventBus = createEventBus((channel, error) =>
			this.reportError(`Extension message handler failed (${channel})`, error),
		);
		this.extContext = createExtensionContext();
	}

	get events(): EventBus {
		return this.eventBus;
	}

	private reportError(message: string, error: unknown): void {
		const text = `${message}: ${error instanceof Error ? error.message : String(error)}`;
		if (this.options.notify) {
			try {
				this.options.notify(text, "error");
				return;
			} catch (notificationError) {
				console.error(
					"[logician] extension notification failed:",
					notificationError,
				);
			}
		}
		console.error(`[logician] ${text}`);
	}

	/**
	 * Load and execute a set of extensions from definitions.
	 * Each extension module is expected to export a default function that
	 * receives an ExtensionAPI instance.
	 *
	 */
	async load(definitions: ExtensionDefinition[]): Promise<void> {
		const generation = this.generation;
		for (const def of definitions) {
			if (generation !== this.generation) return;
			try {
				await this.loadNativeExtension(def, generation);
			} catch (err) {
				this.reportError(`Failed to load extension "${def.name}"`, err);
			}
		}
	}

	/**
	 * Load a native Logician extension.
	 */
	private async loadNativeExtension(
		def: ExtensionDefinition,
		generation: number,
	): Promise<void> {
		const entry = def.path.startsWith("file:")
			? new URL(def.path)
			: pathToFileURL(def.path);
		const revision = createHash("sha256")
			.update(await readFile(entry))
			.digest("hex");
		// Bun's file cache also needs invalidation; URL revisions cover Node ESM.
		delete extensionRequire.cache[
			extensionRequire.resolve(fileURLToPath(entry))
		];
		entry.searchParams.set("logician_revision", revision);
		const mod = await import(
			/* @vite-ignore */ /* @webpackIgnore: true */ entry.href
		);
		if (generation !== this.generation) return;
		const factory = mod.default as
			| ((api: ExtensionAPI) => void | Promise<void>)
			| undefined;
		if (typeof factory !== "function")
			throw new Error("Expected a default extension factory");

		const { api, cleanup } = this.createAPI(def);
		const unload = () => {
			try {
				api.unload?.();
			} finally {
				cleanup();
			}
		};
		try {
			await factory(api);
		} catch (error) {
			try {
				unload();
			} catch (cleanupError) {
				this.reportError(
					`Extension cleanup failed (${def.name})`,
					cleanupError,
				);
			}
			throw error;
		}
		if (generation !== this.generation) {
			unload();
			return;
		}
		this.extensions.push({ def, unload });
	}

	private createAPI(def: ExtensionDefinition): {
		api: ExtensionAPI;
		cleanup: () => void;
	} {
		const source = Symbol(def.path);
		const generation = this.generation;
		let active = true;
		const isActive = () => active && generation === this.generation;
		const ui: ExtensionContext["ui"] = {
			...noopUI,
			notify: (message, type) => {
				if (isActive()) this.options.notify?.(message, type);
			},
		};
		const subscriptions: Array<() => void> = [];
		const ownedHandlers: HandlerEntry[] = [];
		const state = createStateWrapper(def.name);
		const ctx: ExtensionContext = {
			ui,
			state,
			cwd: this.options.cwd,
			sessionId: this.options.sessionId,
		};

		const on = (
			event: ExtensionEventType,
			handler: (event: ExtensionEvent, ctx: ExtensionContext) => unknown,
			options: ExtensionHookOptions = {},
			toolName?: string,
		): (() => void) => {
			if (!isActive()) return () => {};
			if (
				options.failurePolicy !== undefined &&
				options.failurePolicy !== "block" &&
				options.failurePolicy !== "continue"
			)
				throw new Error("Invalid hook failurePolicy");
			if (
				options.timeoutMs !== undefined &&
				(!Number.isFinite(options.timeoutMs) ||
					options.timeoutMs < 0 ||
					options.timeoutMs > 2147483647)
			)
				throw new RangeError("Invalid hook timeoutMs");
			const order = ++this.nextHandler;
			const id = `${this.options.sessionId}:${def.path}:${options.id ?? order}:${event}`;
			if (
				[...this.handlers.values()]
					.flat()
					.some(entry => entry.registration.id === id)
			)
				throw new Error(`Duplicate hook id: ${id}`);
			const unregister = hookDiagnostics.register({
				id,
				source: def.path,
				event,
				order,
				ecosystem: "logician",
				matcher: toolName,
				nativeId: String(options.id ?? order),
				failurePolicy: options.failurePolicy ?? "continue",
				timeoutMs: options.timeoutMs ?? 30000,
			});
			const entry: HandlerEntry = {
				toolName,
				handler,
				ctx,
				source,
				unregister,
				registration: {
					id,
					event,
					source: def.path,
					timeoutMs: options.timeoutMs ?? 30000,
					failurePolicy: options.failurePolicy,
				},
			};
			ownedHandlers.push(entry);
			const list = this.handlers.get(event) ?? [];
			list.push(entry);
			this.handlers.set(event, list);
			return () => {
				entry.unregister();
				const current = this.handlers.get(event) ?? [];
				const filtered = current.filter(h => h !== entry);
				if (filtered.length === 0) {
					this.handlers.delete(event);
				} else {
					this.handlers.set(event, filtered);
				}
				const ownedIndex = ownedHandlers.indexOf(entry);
				if (ownedIndex >= 0) ownedHandlers.splice(ownedIndex, 1);
			};
		};

		const registerTool = (tool: RegisteredTool): void => {
			if (!isActive()) return;
			this.tools.push({
				tool: {
					...tool,
					execute: async (id, args, context) => {
						if (!isActive())
							return {
								content: `Extension ${def.name} is unloaded.`,
								isError: true,
							};
						context.signal?.throwIfAborted();
						return tool.execute(id, args, context);
					},
				},
				source,
			});
		};

		const registerCommand = (command: RegisteredCommand): void => {
			if (!isActive()) return;
			this.commands.push({
				command: {
					...command,
					handler: (args, context) =>
						isActive()
							? command.handler(args, { ...context, ui })
							: `Extension ${def.name} is unloaded.`,
				},
				source,
			});
		};

		const emit = async (event: ExtensionEvent): Promise<void> => {
			if (!isActive()) return;
			await this.emit(event);
		};

		const unload = (): void => {
			active = false;
			this.tools = this.tools.filter(t => t.source !== source);
			this.commands = this.commands.filter(c => c.source !== source);
			for (const [event, list] of this.handlers) {
				const filtered = list.filter(entry => entry.source !== source);
				if (filtered.length === 0) {
					this.handlers.delete(event);
				} else {
					this.handlers.set(event, filtered);
				}
			}
			for (const entry of ownedHandlers) entry.unregister();
			ownedHandlers.length = 0;
			for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
		};

		return {
			cleanup: unload,
			api: {
				on: on as ExtensionAPI["on"],
				beforeTool: (name, handler, options) =>
					on(
						"tool_call",
						(event, ctx) =>
							handler(
								event.input as Parameters<typeof handler>[0],
								ctx,
								event as import("./types.ts").ToolCallEvent,
							),
						options,
						name,
					),
				afterTool: (name, handler, options) =>
					on(
						"tool_result",
						(event, ctx) =>
							handler(
								event.input as Parameters<typeof handler>[0],
								ctx,
								event as import("./types.ts").ToolResultEvent,
							),
						options,
						name,
					),
				registerTool,
				registerCommand,
				emit,
				events: {
					...this.eventBus,
					on: (channel, handler) => {
						if (!isActive()) return () => {};
						const unsubscribe = this.eventBus.on(channel, handler);
						subscriptions.push(unsubscribe);
						return unsubscribe;
					},
				},
				info: { name: def.name, path: def.path },
			},
		};
	}

	/** Get all registered tools from loaded extensions. */
	getTools(): RegisteredTool[] {
		return this.tools.map(entry => entry.tool);
	}

	/** Get all registered commands from loaded extensions. */
	getCommands(): RegisteredCommand[] {
		return this.commands.map(entry => entry.command);
	}

	async executeCommand(
		name: string,
		args: string,
		context?: { sessionId: string; cwd: string },
	): Promise<ExtensionCommandResult | undefined> {
		const command = this.commands.find(
			entry => entry.command.name.toLowerCase() === name.toLowerCase(),
		)?.command;
		if (!command) return undefined;
		return command.handler(args, {
			sessionId: context?.sessionId ?? this.options.sessionId,
			cwd: context?.cwd ?? this.options.cwd,
			ui: noopUI,
		});
	}

	hasHandlers(event: ExtensionEventType): boolean {
		return (this.handlers.get(event)?.length ?? 0) > 0;
	}

	async emit(
		event: ExtensionEvent,
		signal?: AbortSignal,
	): Promise<unknown | undefined> {
		// Snapshot registrations: unloading cannot invalidate an active iterator.
		const list = [...(this.handlers.get(event.type) ?? [])];
		const current: ExtensionEvent = { ...event, context: { ...event.context } };
		let aggregate: Record<string, unknown> = {};
		let firstObserverResult: unknown;
		const shutdownFailures: unknown[] = [];
		for (const entry of list) {
			if (entry.toolName !== undefined && entry.toolName !== event.toolName)
				continue;
			if (!(this.handlers.get(event.type) ?? []).includes(entry)) continue;
			try {
				await invokeHook(
					entry.registration,
					async scopedSignal => {
						const input =
							current.type === "tool_call" &&
							current.input &&
							typeof current.input === "object"
								? structuredClone(current.input)
								: current.input;
						const result = await entry.handler(
							{
								...current,
								input,
								context: {
									...current.context,
									...(current.type === "tool_call"
										? { tool_input: input }
										: {}),
								},
								signal: scopedSignal,
							},
							{ ...entry.ctx, signal: scopedSignal },
						);
						scopedSignal.throwIfAborted();
						const reduced = reduceExtensionResult(current, aggregate, result);
						aggregate = reduced;
						if (firstObserverResult === undefined) firstObserverResult = result;
						return result;
					},
					signal,
					error =>
						this.reportError(
							`Extension handler failed (${event.type}, ${entry.registration.source})`,
							error,
						),
				);
			} catch (error) {
				if (event.type !== "session_shutdown" || signal?.aborted) throw error;
				shutdownFailures.push(error);
			}
			if (
				event.type === "tool_call" &&
				(aggregate.block === true || aggregate.content !== undefined)
			)
				break;
		}
		if (shutdownFailures.length === 1) throw shutdownFailures[0];
		if (shutdownFailures.length > 1)
			throw new AggregateError(
				shutdownFailures,
				"Extension shutdown hooks failed",
			);
		if (Object.keys(aggregate).length) return aggregate;
		return [
			"tool_call",
			"tool_result",
			"context",
			"before_agent_start",
			"before_provider_request",
		].includes(event.type)
			? undefined
			: firstObserverResult;
	}

	/** Access the shared extension context. */
	getExtensionContext(): ReturnType<typeof createExtensionContext> {
		return this.extContext;
	}

	/** Update the shared extension context with current run state. */
	updateContext(
		updates: Partial<ReturnType<typeof createExtensionContext>>,
	): void {
		Object.assign(this.extContext, updates);
	}

	/** Interception is separate from execution notifications forwarded by the event router. */
	getHooks(): ExtensionHooks | undefined {
		if (this.handlers.size === 0) return undefined;
		const context = () => ({
			sessionId: this.options.sessionId,
			cwd: this.options.cwd,
		});
		return {
			transformContext: async ({ messages, iteration }, signal) => {
				const result = await this.emit(
					{
						type: "context",
						context: { ...context(), messages: [...messages], iteration },
					},
					signal,
				);
				return result as
					| import("../contracts/messages.ts").TransformContextResult
					| undefined;
			},
			beforeToolCall: async ({ toolCall, args }, signal) => {
				try {
					const result = (await this.emit(
						{
							type: "tool_call",
							toolName: toolCall.name,
							toolCallId: toolCall.id,
							input: args,
							context: {
								...context(),
								toolCallId: toolCall.id,
								tool_name: toolCall.name,
								tool_input: args,
							},
						},
						signal,
					)) as import("./types.ts").ToolCallDecision | undefined;
					return result?.block
						? {
								content:
									result.reason ?? result.content ?? "Blocked by extension",
								isError: true,
							}
						: result;
				} catch (error) {
					if (error instanceof HookPolicyError)
						return { content: error.message, isError: true };
					throw error;
				}
			},
			afterToolCall: async ({ toolCall, args, result, isError }, signal) =>
				(await this.emit(
					{
						type: "tool_result",
						toolName: toolCall.name,
						toolCallId: toolCall.id,
						input: args,
						content: result,
						isError,
						context: {
							...context(),
							toolCallId: toolCall.id,
							tool_name: toolCall.name,
							tool_input: args,
							tool_result: result,
							is_error: isError,
						},
					},
					signal,
				)) as import("./types.ts").ToolResultPatch | undefined,
			beforeProviderRequest: async (request, signal) =>
				(await this.emit(
					{
						type: "before_provider_request",
						context: { ...context(), ...request },
					},
					signal,
				)) as
					| import("../contracts/messages.ts").BeforeProviderRequestResult
					| undefined,
			afterProviderResponse: async (response, signal) => {
				await this.emit(
					{
						type: "after_provider_response",
						context: { ...context(), ...response },
					},
					signal,
				);
			},
		};
	}

	/** Invalidate registration/tool/command handles while retaining cleanup handlers. */
	closeAdmission(): void {
		this.generation++;
	}

	/** Clean up loaded extensions. */
	destroy(): void {
		this.generation++;
		const errors: unknown[] = [];
		for (const ext of this.extensions.splice(0)) {
			try {
				ext.unload?.();
			} catch (error) {
				errors.push(error);
			}
		}
		this.handlers.clear();
		this.tools.length = 0;
		this.commands.length = 0;
		this.eventBus.clear();
		this.extContext = createExtensionContext();
		if (errors.length)
			throw new AggregateError(errors, "Extension cleanup failed");
	}

	/**
	 * Emit a Logician event to all registered native extensions.
	 */
	async emitToAll(event: ExtensionEvent): Promise<unknown | undefined> {
		return this.emit(event);
	}
}
