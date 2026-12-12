import type { RuntimeEvent } from "../../engine/contracts/events.ts";
import type { AgentConfig } from "../../engine/index.ts";
import type { RuntimeSettingsPatch } from "../types.ts";
import {
	type RuntimeSettingsView,
	type RuntimeToggleKey,
	SettingsGateway,
} from "./settings-gateway.ts";

type ThinkingLevel = NonNullable<AgentConfig["thinkingLevel"]>;

export interface RuntimeConfigurationDependencies {
	config: AgentConfig;
	backend: { setDefaultThinkingLevel(level: ThinkingLevel): void };
	session: () => RuntimeSettingsSession | null;
	sessionId: () => string;
	tools: RuntimeSettingsTools;
	interactions: { readonly mode: string };
	legroom: {
		isEnabled(): boolean;
		setEnabled(enabled: boolean): void;
	};

	defaultTools: () => AgentConfig["tools"];
	emit: (event: RuntimeEvent) => void;
	postEditDiagnostics: boolean;
	/** Runtime-owned snapshot reused when constructing a replacement session. */
	compaction?: { enabled?: boolean };
}

export interface RuntimeSettingsSession {
	configure(patch: Partial<AgentConfig>): void;
	models: { setThinkingLevel(level: ThinkingLevel): void };
	enableAutoCompaction(enabled: boolean): void;
}

export interface RuntimeSettingsTools {
	setGraphicianEnabled(enabled: boolean): void;
	setFffgrepEnabled(enabled: boolean): void;
}

/** Owns mutable runtime settings and propagates each change to live capabilities. */
export class RuntimeConfiguration {
	private readonly dependencies: RuntimeConfigurationDependencies;
	private readonly settings: SettingsGateway;
	private postEditDiagnosticsEnabled: boolean;

	constructor(dependencies: RuntimeConfigurationDependencies) {
		this.dependencies = dependencies;
		this.postEditDiagnosticsEnabled = dependencies.postEditDiagnostics;
		this.settings = new SettingsGateway({
			config: () => this.dependencies.config,
			patchCore: patch => this.patchCore(patch),
			setThinkingLevel: level => {
				if (level !== undefined) this.setThinkingLevel(level);
			},
			setTemperature: value => this.setTemperature(value),
			setSteeringInterrupt: enabled =>
				this.patchCore({ steeringInterrupt: enabled }),
			setToggle: (key, enabled) => this.setToggle(key, enabled),
			permissionMode: () => this.dependencies.interactions.mode,
			postEditDiagnostics: () => this.postEditDiagnosticsEnabled,
			legroomEnabled: () => this.dependencies.legroom.isEnabled(),
		});
	}

	update(patch: RuntimeSettingsPatch): void {
		this.settings.update(patch);
	}

	read(): RuntimeSettingsView {
		return this.settings.read();
	}

	get postEditDiagnostics(): boolean {
		return this.postEditDiagnosticsEnabled;
	}

	get legroomEnabled(): boolean {
		return this.dependencies.legroom.isEnabled();
	}

	private patchCore(patch: Partial<AgentConfig>): void {
		Object.assign(this.dependencies.config, patch);
		this.dependencies.session()?.configure(patch);
	}

	private setThinkingLevel(level: ThinkingLevel): void {
		this.dependencies.config.thinkingLevel = level;
		this.dependencies.session()?.models.setThinkingLevel(level);
		this.dependencies.backend.setDefaultThinkingLevel(level);
	}

	private setTemperature(temperature: number): void {
		this.patchCore({ temperature });
	}

	private setToggle(key: RuntimeToggleKey, enabled: boolean): void {
		if (key === "postEditDiagnostics") {
			this.postEditDiagnosticsEnabled = enabled;
			return;
		}
		if (key === "legroomEnabled") {
			this.dependencies.legroom.setEnabled(enabled);
			this.notice(
				"Legroom",
				enabled ? "Legroom SDK enabled" : "Legroom SDK disabled",
			);
			return;
		}
		if (key === "graphicianEnabled" || key === "fffgrepEnabled") {
			this.setToolToggle(key, enabled);
			return;
		}

		// Capability-owned toggles returned above; remaining keys belong to core.
		this.patchCore({ [key]: enabled });
		if (key === "proactiveCompactionEnabled") {
			if (this.dependencies.compaction)
				this.dependencies.compaction.enabled = enabled;
			this.dependencies.session()?.enableAutoCompaction(enabled);
		}
	}

	private setToolToggle(
		key: "graphicianEnabled" | "fffgrepEnabled",
		enabled: boolean,
	): void {
		this.dependencies.config[key] = enabled;
		if (key === "graphicianEnabled") {
			this.dependencies.tools.setGraphicianEnabled(enabled);
		} else {
			this.dependencies.tools.setFffgrepEnabled(enabled);
		}
		this.refreshTools();
	}

	private refreshTools(): void {
		this.dependencies.config.tools = this.dependencies.defaultTools();
		this.dependencies.session()?.configure({
			tools: this.dependencies.config.tools,
		});
	}

	private notice(label: string, text: string): void {
		this.dependencies.emit({ type: "notice", level: "info", label, text });
	}
}
