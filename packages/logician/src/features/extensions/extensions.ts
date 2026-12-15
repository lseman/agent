/** Owns native extension discovery, lifecycle, and contributed commands. */

import {
	readdir as readdirAsync,
	readFile as readFileAsync,
} from "node:fs/promises";
import path from "node:path";
import { parseFrontmatter } from "../../engine/configuration/frontmatter.ts";
import type { ExtensionCommandResult } from "../../engine/index.ts";
import { ExtensionRunner, loadExtensions } from "../../engine/index.ts";
import type { Skill } from "../skills/loader.ts";

// ── Options ────────────────────────────────────────────────────────────────────

export interface ExtensionManagerOptions {
	sessionId: string;
	cwd: string;
	extensionDirs?: { user?: string; paths?: string[] };
	projectTrusted: boolean;
	notify?: ConstructorParameters<typeof ExtensionRunner>[0]["notify"];
}

// ── ExtensionRegistry class ─────────────────────────────────────────────────────

export class ExtensionRegistry {
	private readonly opts: ExtensionManagerOptions;
	private _runner: ExtensionRunner | null = null;
	private loadPromise: Promise<void> = Promise.resolve();
	private closed = false;
	private activation?: AbortController;
	private stopping?: Promise<void>;
	private retirement?: { runner: ExtensionRunner; promise: Promise<void> };

	constructor(opts: ExtensionManagerOptions) {
		this.opts = opts;
	}

	/** Access the internal runner for harness wiring. */
	get runner(): ExtensionRunner | null {
		return this._runner;
	}

	/** Whether the manager has been initialized. */
	isInitialized(): boolean {
		return this._runner !== null;
	}

	/** Start lazily; concurrent callers join the complete discovery/load operation. */
	initialize(): Promise<void> {
		if (this.closed) return Promise.resolve();
		if (this._runner && this.retirement?.runner === this._runner)
			return this.retirement.promise.then(() => this.initialize());
		if (this._runner) return this.loadPromise;

		const activation = new AbortController();
		this.activation = activation;
		const runner = new ExtensionRunner({
			sessionId: this.opts.sessionId,
			cwd: this.opts.cwd,
			notify: this.opts.notify,
		});

		this._runner = runner;
		const extResult = loadExtensions({
			userDir: this.opts.extensionDirs?.user,
			projectDir: this.opts.projectTrusted ? this.opts.cwd : undefined,
			explicitPaths: this.opts.extensionDirs?.paths,
		});

		this.loadPromise = runner.load(extResult.extensions).then(async () => {
			if (this.closed || this._runner !== runner || activation.signal.aborted)
				return;
			await runner.emit(
				{
					type: "session_start",
					context: { sessionId: this.opts.sessionId, cwd: this.opts.cwd },
				},
				activation.signal,
			);
		});
		return this.loadPromise;
	}

	/** Reload extensions (used by /reload). Discards old runner and discovers fresh. */
	async reload(): Promise<void> {
		if (this.closed) return;

		await this.retireRunner("reload");
		if (!this.closed) await this.initialize();
	}

	/** Stop new registrations and abort pending startup without removing cleanup hooks. */
	closeAdmission(): void {
		this.closed = true;
		this.activation?.abort();
		this._runner?.closeAdmission();
	}

	/** Await native shutdown hooks before synchronous unload; concurrent callers join. */
	shutdown(): Promise<void> {
		if (!this.stopping) {
			this.closeAdmission();
			this.stopping = this.retireRunner("shutdown");
		}
		return this.stopping;
	}

	private retireRunner(reason: "reload" | "shutdown"): Promise<void> {
		const runner = this._runner;
		if (!runner) return Promise.resolve();
		if (this.retirement?.runner === runner) return this.retirement.promise;
		this.activation?.abort();
		runner.closeAdmission();
		// Publish the shared promise before user handlers can call back into lifecycle.
		const promise = Promise.resolve().then(async () => {
			const failures: unknown[] = [];
			try {
				await runner.emit({
					type: "session_shutdown",
					context: {
						sessionId: this.opts.sessionId,
						cwd: this.opts.cwd,
						reason,
					},
				});
			} catch (error) {
				failures.push(error);
			}
			try {
				runner.destroy();
			} catch (error) {
				failures.push(error);
			} finally {
				if (this._runner === runner) this._runner = null;
			}
			if (failures.length === 1) throw failures[0];
			if (failures.length > 1)
				throw new AggregateError(failures, "Extension shutdown failed");
		});
		this.retirement = { runner, promise };
		return promise;
	}

	/** Synchronous emergency disposal; ordinary runtime shutdown uses shutdown(). */
	close(): void {
		this.closeAdmission();
		const runner = this._runner;
		this._runner = null;
		runner?.destroy();
	}

	/** Wait for extensions to finish loading. */
	getLoadPromise(): Promise<void> {
		return this.loadPromise;
	}

	// ── Commands ─────────────────────────────────────────────────────────────

	/** Get registered extension commands. */
	getCommands(): Array<{
		name: string;
		description: string;
		usage?: string;
		acceptsArgs?: boolean;
	}> {
		return (this._runner?.getCommands() ?? []).map(cmd => ({
			name: cmd.name,
			description: cmd.description,
			usage: cmd.usage,
			acceptsArgs: cmd.acceptsArgs,
		}));
	}

	/** Execute a registered extension command. */
	async executeCommand(
		name: string,
		args: string,
		context?: { sessionId: string; cwd: string },
	): Promise<ExtensionCommandResult | undefined> {
		return (
			this._runner?.executeCommand(name, args, context) ??
			Promise.resolve(undefined)
		);
	}
}

// ── Plugin command loading ────────────────────────────────────────────────────

/**
 * Load skill-like command definitions from plugin command directories.
 * Each enabled plugin may have a `commands/` subdirectory with .md files.
 */
export async function loadPluginCommands(
	plugins: Array<{ name: string; installPath: string }>,
): Promise<Skill[]> {
	const out: Skill[] = [];
	for (const { name: pluginName, installPath } of plugins) {
		const dir = path.join(installPath, "commands");
		let entries: string[];
		try {
			entries = await readdirAsync(dir);
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.endsWith(".md")) continue;
			const filePath = path.join(dir, entry);
			let raw: string;
			try {
				raw = await readFileAsync(filePath, "utf8");
			} catch {
				continue;
			}
			const parsed = parseFrontmatter<Record<string, unknown>>(raw);
			const frontmatter = parsed.ok ? parsed.value.frontmatter : {};
			const body = parsed.ok ? parsed.value.body : raw;
			const cmdName = entry.slice(0, -3);
			const description =
				typeof frontmatter.description === "string" &&
				frontmatter.description.trim()
					? frontmatter.description
					: `Command from the ${pluginName} plugin.`;
			out.push({
				name: `${pluginName}:${cmdName}`,
				displayName: cmdName,
				description,
				content: body,
				filePath,
				baseDir: dir,
				slashName: `${pluginName}:${cmdName}`,
				disableModelInvocation: true,
				aliases: [cmdName],
				source: "path",
			});
		}
	}
	return out;
}
