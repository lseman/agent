import os from "node:os";
import path from "node:path";
import {
	type PluginRuntime,
	runPluginBackend,
} from "../../adapters/claude-code/runtime.ts";
import type { RuntimeEvent } from "../../engine/contracts/events.ts";
import { loadPluginCommands } from "../../features/extensions/extensions.ts";
import { loadPrompts, type Prompt } from "../../features/prompts/loader.ts";
import {
	formatSkillCatalog,
	loadSkills,
	type Skill,
} from "../../features/skills/loader.ts";
import { RuntimeStartupCoordinator } from "../lifecycle/startup-coordinator.ts";
import {
	getProjectPromptDirs,
	getProjectSkillDirs,
} from "./resource-directories.ts";

export interface ResourceLoaders {
	listPlugins: typeof runPluginBackend;
	skills: typeof loadSkills;
	prompts: typeof loadPrompts;
	commands: typeof loadPluginCommands;
}
const DEFAULT_LOADERS: ResourceLoaders = {
	listPlugins: runPluginBackend,
	skills: loadSkills,
	prompts: loadPrompts,
	commands: loadPluginCommands,
};

/** Owns discovery snapshots; stale asynchronous reads cannot publish after reset. */
export class ResourceCatalog {
	skills: Skill[] = [];
	prompts: Prompt[] = [];
	pluginRoots: Array<{ name: string; installPath: string }> = [];
	context: string | null = null;
	skillsReady = false;
	private readonly skillStartup = new RuntimeStartupCoordinator(
		(_source, signal) => this.discoverSkills(signal),
	);
	private readonly promptStartup = new RuntimeStartupCoordinator(
		(_source, signal) => this.discoverPrompts(signal),
	);
	constructor(
		private readonly options: {
			plugins?: Pick<PluginRuntime, "command">;
			cwd: string;
			trusted: boolean;
			emit: (event: RuntimeEvent) => void;
			changed: () => void;
		},
		private readonly loaders: ResourceLoaders = DEFAULT_LOADERS,
	) {}

	ensureSkills(): Promise<void> {
		return this.skillStartup.ensure();
	}
	ensurePrompts(): Promise<void> {
		return this.promptStartup.ensure();
	}
	reset(clearResources = true): void {
		this.skillStartup.reset();
		this.promptStartup.reset();
		this.skillsReady = false;
		this.context = null;
		if (clearResources) {
			this.skills = [];
			this.prompts = [];
			this.pluginRoots = [];
		}
	}

	private async discoverSkills(signal: AbortSignal): Promise<void> {
		let registry: Awaited<ReturnType<ResourceLoaders["listPlugins"]>>;
		try {
			registry = await (
				this.options.plugins?.command ?? this.loaders.listPlugins
			)("list", [], { signal });
		} catch {
			if (signal.aborted) return;
			this.pluginWarning(
				"Plugin discovery failed; loading local skills. Use /reload to retry.",
			);
			registry = { plugins: [] };
		}
		if (signal.aborted) return;
		const roots = (registry.plugins ?? []).flatMap(plugin => {
			const installPath = String(plugin.install_path || "");
			return plugin.enabled !== false && plugin.on_disk !== false && installPath
				? [{ name: String(plugin.name || plugin.plugin_id || ""), installPath }]
				: [];
		});
		const directories = [
			...roots.map(plugin => path.join(plugin.installPath, "skills")),
			path.join(os.homedir(), ".agents", "skills"),
			...(this.options.trusted ? getProjectSkillDirs(this.options.cwd) : []),
		];
		const { skills: raw, diagnostics } = await this.loaders.skills(directories);
		if (signal.aborted) return;
		const skills = raw.map(skill => {
			const owner = roots.find(plugin =>
				skill.filePath.startsWith(plugin.installPath + path.sep),
			);
			return !owner?.name || skill.name.startsWith(`${owner.name}:`)
				? skill
				: {
						...skill,
						name: `${owner.name}:${skill.name}`,
						slashName: `${owner.name}:${skill.slashName}`,
						aliases: [...(skill.aliases ?? []), skill.name],
					};
		});
		try {
			skills.push(...(await this.loaders.commands(roots)));
		} catch {
			if (signal.aborted) return;
			this.pluginWarning(
				"Plugin command discovery failed; local skills remain available. Use /reload to retry.",
			);
		}
		if (signal.aborted) return;
		this.skills = skills;
		this.pluginRoots = roots;
		this.context = formatSkillCatalog(
			skills.filter(skill => !skill.disableModelInvocation),
		);
		this.skillsReady = true;
		this.options.changed();
		for (const diagnostic of diagnostics) {
			if (signal.aborted) return;
			this.options.emit({
				type: "notice",
				level: "warn",
				label: "Skills",
				text: `${diagnostic.code}: ${diagnostic.message}`,
			});
		}
	}

	private pluginWarning(text: string): void {
		this.options.emit({ type: "notice", level: "warn", label: "Skills", text });
	}

	private async discoverPrompts(signal: AbortSignal): Promise<void> {
		if (!this.options.trusted) return;
		const directories = getProjectPromptDirs(this.options.cwd);
		const prompts = directories.length
			? await this.loaders.prompts(directories)
			: [];
		if (signal.aborted) return;
		this.prompts = prompts;
	}
}
