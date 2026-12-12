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
import { createExtensionContext } from "./context.ts";
import { createEventBus, type EventBus } from "./event-bus.ts";
import { createExtensionState } from "./state.ts";
import type {
	ExtensionAPI,
	ExtensionCommandResult,
	ExtensionContext,
	ExtensionDefinition,
	ExtensionEvent,
	ExtensionEventHandler,
	ExtensionEventType,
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
	handler: ExtensionEventHandler;
	ctx: ExtensionContext;
	source: symbol;
}

export class ExtensionRunner {
	private generation = 0;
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
			handler: ExtensionEventHandler,
		): (() => void) => {
			if (!isActive()) return () => {};
			const entry: HandlerEntry = { handler, ctx, source };
			ownedHandlers.push(entry);
			const list = this.handlers.get(event) ?? [];
			list.push(entry);
			this.handlers.set(event, list);
			return () => {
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
			ownedHandlers.length = 0;
			for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
		};

		return {
			cleanup: unload,
			api: {
				on,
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

	async emit(event: ExtensionEvent): Promise<unknown | undefined> {
		const list = this.handlers.get(event.type) ?? [];
		let firstResult: unknown | undefined;
		for (const { handler, ctx } of list) {
			try {
				const result = await handler(event, ctx);
				if (firstResult === undefined && result !== undefined) {
					firstResult = result;
				}
			} catch (error: unknown) {
				this.reportError(`Extension handler failed (${event.type})`, error);
			}
		}
		return firstResult;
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

	/** Get hooks to wire into the agent runner. */
	getHooks(): ExtensionHooks | undefined {
		if (this.handlers.size === 0) return undefined;

		const hooks: ExtensionHooks = {};

		hooks.transformContext = async ({ messages, iteration }) => {
			if (!this.hasHandlers("context")) return undefined;
			const result = await this.emitToAll({
				type: "context",
				context: {
					sessionId: this.options.sessionId,
					cwd: this.options.cwd,
					messages: [...messages],
					iteration,
				},
			});
			if (result && typeof result === "object") {
				const transformed = (result as { messages?: unknown[] }).messages;
				if (Array.isArray(transformed))
					return { messages: transformed as typeof messages };
			}
			return undefined;
		};

		hooks.beforeToolCall = async ({ toolCall, args }) => {
			// Use typed event name: tool_execution_start
			const event: ExtensionEvent = {
				type: "tool_execution_start",
				context: {
					sessionId: this.options.sessionId,
					cwd: this.options.cwd,
					toolCallId: toolCall.id,
					tool_name: toolCall.name,
					tool_input: args,
				},
			} as unknown as ExtensionEvent;
			const result = await this.emit(event);
			if (result && typeof result === "object") {
				const hookResult = result as {
					block?: boolean | undefined;
					reason?: string | undefined;
					args?: Record<string, unknown> | undefined;
					content?: string | undefined;
					isError?: boolean | undefined;
				};
				if (hookResult.block) {
					return {
						content:
							hookResult.reason || hookResult.content || "Blocked by extension",
						isError: true,
					};
				}
				if (hookResult.content !== undefined || hookResult.args !== undefined) {
					return {
						content: hookResult.content,
						args: hookResult.args,
						isError: hookResult.isError,
					};
				}
			}
			return undefined;
		};

		hooks.afterToolCall = async ({ toolCall, result, isError }) => {
			// Use typed event name: tool_execution_end
			const event: ExtensionEvent = {
				type: "tool_execution_end",
				context: {
					sessionId: this.options.sessionId,
					cwd: this.options.cwd,
					toolCallId: toolCall.id,
					tool_name: toolCall.name,
					tool_input: JSON.parse(toolCall.arguments || "{}"),
					tool_result: result,
					is_error: isError,
				},
			} as unknown as ExtensionEvent;
			const emitted = await this.emit(event);
			if (emitted && typeof emitted === "object") {
				const hookResult = emitted as {
					content?: string | undefined;
					isError?: boolean | undefined;
					terminate?: boolean | undefined;
				};
				if (
					hookResult.content !== undefined ||
					hookResult.isError !== undefined ||
					hookResult.terminate !== undefined
				) {
					return hookResult;
				}
			}
			return undefined;
		};

		return hooks;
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
