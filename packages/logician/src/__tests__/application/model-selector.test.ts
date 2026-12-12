import { expect, test } from "bun:test";
import { ModelSelector } from "../../application/configuration/model-selector.ts";
import { AgentSession } from "../../engine/agent/agent-session.ts";
import { type AgentConfig, OpenAIBackend } from "../../engine/index.ts";

function fixture() {
	const config: AgentConfig = {
		model: "first",
		baseUrl: "http://first.invalid",
		runtimeHooksEnabled: false,
		models: [
			{ name: "First", model: "first", url: "http://first.invalid" },
			{ name: "Second", model: "second", url: "http://second.invalid" },
		],
		tools: [
			{
				name: "noop",
				description: "test",
				parameters: { type: "object" },
				execute: async () => "ok",
			},
		],
	};
	const session = new AgentSession({
		config: { ...config },
		backend: new OpenAIBackend(config),
	});
	return {
		config,
		session,
		selector: new ModelSelector(
			() => config,
			() => session,
		),
	};
}

test("model cycling synchronizes runtime model and endpoint", () => {
	const { config, session, selector } = fixture();
	expect(selector.cycle()).toBe("second");
	expect(config.model).toBe(session.models.model);
	expect(config.baseUrl).toBe(session.models.baseUrl);
	expect(
		selector
			.options()
			.filter(option => option.active)
			.map(option => option.model),
	).toEqual(["second"]);
	expect(selector.cycle("backward")).toBe("first");
	expect(config.model).toBe("first");
	expect(config.baseUrl).toBe("http://first.invalid");
});

test("named model selection resolves its endpoint with and without a session", () => {
	for (const live of [false, true]) {
		const { config, session } = fixture();
		const selector = new ModelSelector(
			() => config,
			() => (live ? session : null),
		);
		selector.select("second");
		expect(config.model).toBe("second");
		expect(config.baseUrl).toBe("http://second.invalid");
		if (live) expect(session.models.baseUrl).toBe(config.baseUrl);
	}
});
