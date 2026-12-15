import type {
	PluginCommandResult,
	PluginRuntime,
} from "../../adapters/claude-code/runtime.ts";
import {
	createPluginRuntime,
	splitPluginArgs,
} from "../../adapters/claude-code/runtime.ts";
import type { AgentConfig } from "../../engine/index.ts";
import { formatPluginResult } from "../plugin-result-formatter.ts";
import { RuntimeStartupCoordinator } from "./startup-coordinator.ts";

const EMPTY_HOOK_RESULT: PluginCommandResult = {
	additional_contexts: [],
	context_messages: [],
	initial_user_message: "",
};

export interface PluginLifecycleDependencies {
	plugins?: PluginRuntime;
	config: () => AgentConfig;
	baseSystemPrompt: () => string;
	sessionId: () => string;
	tools: PluginResourceHost;
	injectSubagents: (signal?: AbortSignal) => Promise<void>;
}

export interface PluginResourceHost {
	getMcpSystemContext(): string | null;
	getSkillsContext(): string | null;
	injectSkillsFromPlugins(): Promise<void>;
	injectPrompts(): Promise<void>;
}

export interface PluginLifecycleStatus {
	pluginCount: number;
	hookResult: PluginCommandResult | null;
}

/** Owns plugin startup, injected context, resource refresh, and shutdown hooks. */
export class PluginLifecycle {
	private readonly dependencies: PluginLifecycleDependencies;
	private readonly startup = new RuntimeStartupCoordinator((source, signal) =>
		this.runStartup(source, signal),
	);
	private hookResult: PluginCommandResult | null = null;
	private pluginCount = 0;
	private readonly plugins: PluginRuntime;

	constructor(dependencies: PluginLifecycleDependencies) {
		this.dependencies = dependencies;
		this.plugins = dependencies.plugins ?? createPluginRuntime();
	}

	async ensureStarted(source = "startup"): Promise<void> {
		await this.startup.ensure(source);
	}

	reset(options: { clearResult?: boolean } = {}): void {
		this.startup.reset();
		if (options.clearResult) this.hookResult = null;
	}

	refreshContext(): void {
		this.applyContext(this.hookResult ?? EMPTY_HOOK_RESULT);
	}

	applyContext(result: PluginCommandResult): void {
		this.hookResult = result;
		const messageContexts = Array.isArray(result.context_messages)
			? result.context_messages.flatMap(message =>
					message &&
					typeof message === "object" &&
					typeof message.content === "string"
						? [message.content]
						: [],
				)
			: [];
		const contexts = [
			...(result.additional_contexts || []),
			...messageContexts,
			result.initial_user_message || "",
		]
			.map(item => String(item || "").trim())
			.filter(
				(item, index, all) => Boolean(item) && all.indexOf(item) === index,
			);

		const injected: string[] = [];
		if (contexts.length) {
			injected.push(
				`<startup-hook-context>\n${contexts.join("\n\n")}\n</startup-hook-context>`,
			);
		}
		const mcpContext = this.dependencies.tools.getMcpSystemContext();
		const skillsContext = this.dependencies.tools.getSkillsContext();
		if (mcpContext) injected.push(mcpContext);
		if (skillsContext) injected.push(skillsContext);

		this.dependencies.config().systemPrompt = injected.length
			? `${this.dependencies.baseSystemPrompt()}\n\n${injected.join("\n\n")}`
			: this.dependencies.baseSystemPrompt();
	}

	async snapshot(): Promise<PluginCommandResult> {
		return this.plugins.command("list", []);
	}

	async setEnabled(
		pluginId: string,
		enabled: boolean,
	): Promise<PluginCommandResult> {
		const result = await this.plugins.command(enabled ? "enable" : "disable", [
			pluginId,
		]);
		if (result.status !== "error") {
			this.startup.reset();
			await this.ensureStarted();
		}
		return result;
	}

	async runCommand(input: string): Promise<string> {
		const parts = splitPluginArgs(input);
		const action = (parts.shift() || "list").toLowerCase();
		if (action === "help" || action === "-h" || action === "--help") {
			return [
				"# Plugins",
				"Usage: /plugins [list|enable|disable|install|remove|update|deps|info|hooks|run-hooks]",
				"",
				"- /plugins list",
				"- /plugins enable <plugin>",
				"- /plugins disable <plugin>",
				"- /plugins hooks [startup|clear|compact|Stop|PreToolUse|PostToolUse|SessionEnd]",
				"- /plugins run-hooks [startup|clear|compact]",
			].join("\n");
		}

		const backendAction = action === "refresh" ? "run-hooks" : action;
		const result = await this.plugins.command(backendAction, parts);
		if (backendAction === "run-hooks" && result.status !== "error") {
			this.hookResult = result;
			this.applyContext(result);
		}
		return formatPluginResult(backendAction, result);
	}

	async endSession(reason: string): Promise<void> {
		this.startup.reset();
		const config = this.dependencies.config();
		if (config.runtimeHooksEnabled === false) return;
		try {
			await this.plugins.hook("SessionEnd", {
				session_id: this.dependencies.sessionId(),
				transcript_path: config.hookTranscriptPath || "",
				cwd: config.cwd || process.cwd(),
				reason,
			});
		} catch {
			// SessionEnd hooks are best-effort during shutdown/reset.
		}
	}

	status(): PluginLifecycleStatus {
		return { pluginCount: this.pluginCount, hookResult: this.hookResult };
	}

	private async runStartup(source: string, signal: AbortSignal): Promise<void> {
		const sessionId = this.dependencies.sessionId();
		const snapshot = await this.plugins.command("list", [], { signal });
		if (signal.aborted) return;
		this.pluginCount = (snapshot.plugins || []).filter(
			plugin => plugin.enabled !== false && plugin.on_disk !== false,
		).length;
		const config = this.dependencies.config();
		if (config.runtimeHooksEnabled !== false) {
			const result = await this.plugins.sessionStart(
				{
					source,
					session_id: sessionId,
					transcript_path: config.hookTranscriptPath,
					cwd: config.cwd || process.cwd(),
				},
				{ signal },
			);
			if (signal.aborted) return;
			this.hookResult = result;
			if (result.status !== "error") this.applyContext(result);
		}
		await this.dependencies.tools.injectSkillsFromPlugins();
		if (signal.aborted) return;
		this.refreshContext();
		await this.dependencies.tools.injectPrompts();
		if (signal.aborted) return;
		await this.dependencies.injectSubagents(signal);
	}
}
