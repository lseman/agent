import type { AgentSession } from "../../engine/agent/agent-session.ts";
import {
	clampThinkingLevel,
	resolveModelUrl,
} from "../../engine/configuration/models.ts";
import type { AgentConfig, AgentModelConfig } from "../../engine/index.ts";
import { isAutomaticModel } from "../../engine/providers/model-discovery.ts";

export interface ModelOption {
	key: string;
	name: string;
	model: string;
	url: string;
	active: boolean;
	/** Per-model context window cap (tokens), when configured. */
	contextWindow?: number | undefined;
}

/** Model selection and endpoint changes for a live runtime. */
export class ModelSelector {
	constructor(
		private readonly config: () => AgentConfig,
		private readonly session: () => AgentSession | null,
	) {}

	current(): string {
		return this.session()?.models.model ?? this.config().model ?? "";
	}

	baseUrl(): string {
		return this.config().baseUrl;
	}

	list(): string[] {
		const configured = this.config().models;
		return configured?.length
			? configured.map(model => model.model)
			: [this.current()];
	}

	options(): ModelOption[] {
		const configured = this.config().models ?? [];
		if (configured.length === 0) {
			return [
				{
					key: this.current(),
					name: this.current(),
					model: this.current(),
					url: this.baseUrl(),
					active: true,
				},
			];
		}
		return configured.map((option, index) => {
			const url = option.url || this.config().baseUrl;
			return {
				key: `${index}:${option.name}`,
				name: option.name,
				model: option.model,
				url,
				active:
					(option.model === this.current() ||
						(isAutomaticModel(option.model) &&
							isAutomaticModel(this.config().model))) &&
					url === this.baseUrl(),
				contextWindow: option.contextWindow,
			};
		});
	}

	selectOption(key: string): { model: string; url: string } | null {
		const option = this.options().find(candidate => candidate.key === key);
		if (!option) return null;
		this.session()?.models.setEndpoint(option.model, option.url);
		this.config().model = option.model;
		this.config().baseUrl = option.url;
		return { model: option.model, url: option.url };
	}

	cycle(direction: "forward" | "backward" = "forward"): string | null {
		const session = this.session();
		if (!session) return null;
		const model = session.models.cycle(direction);
		const config = this.config();
		config.model = session.models.model;
		config.baseUrl = session.models.baseUrl;
		if ((config.thinkingLevel ?? "off") !== session.models.thinkingLevel)
			config.thinkingLevel = clampThinkingLevel(session.models.thinkingLevel);
		return model;
	}

	setAvailable(models: AgentModelConfig[]): void {
		this.config().models = models;
		this.session()?.models.setModels(models);
	}

	select(model: string): void {
		const config = this.config();
		const url = resolveModelUrl(config.models, model, config.baseUrl);
		this.session()?.models.setModel(model);
		config.model = model;
		config.baseUrl = url;
	}
}
