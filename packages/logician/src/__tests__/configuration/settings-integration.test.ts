import { expect, test } from "bun:test";
import { parseRuntimeSettingsPatch } from "../../application/configuration/settings-patch.ts";
import type { RuntimeSettingsPatch } from "../../application/types.ts";
import { validateConfig } from "../../configuration/config.ts";
import type { AgentConfig } from "../../engine/index.ts";
import { createDelegatedConfig } from "../../features/delegation/configuration.ts";
import {
	type CfgHost,
	CfgProtocolHandler,
} from "../../resources/cfg-protocol.ts";
import { parseInternalUrl } from "../../resources/parse.ts";

const url = (href: string) => parseInternalUrl(href);

function liveHost(
	live: Record<string, unknown>,
	config: Record<string, unknown> = {},
) {
	const patches: RuntimeSettingsPatch[] = [];
	const host: CfgHost = {
		resolve: () => ({ config, provenance: [] }),
		liveValues: () => live,
		applyLive: patch => {
			patches.push(patch);
		},
		save: () => true,
		approve: async () => "once",
	};
	return { host, patches };
}

test("subagents inherit command rewriting, tool cache, and stream policy", () => {
	const streamOptions = { timeoutMs: 1234 };
	const child = createDelegatedConfig(
		{
			rtkProxyEnabled: true,
			cacheSize: 7,
			cacheTtlMs: 8,
			streamOptions,
		} as AgentConfig,
		{
			model: "child",
			cwd: "/workspace",
			systemPrompt: "prompt",
			tools: [],
			onEvent: () => {},
		},
	);
	expect(child.rtkProxyEnabled).toBe(true);
	expect(child.cacheSize).toBe(7);
	expect(child.cacheTtlMs).toBe(8);
	expect(child.streamOptions).toEqual(streamOptions);
});

test.each(["maxTokens", "maxIterations"])(
	"%s rejects fractional runtime patches",
	key => {
		expect(() => parseRuntimeSettingsPatch({ [key]: 1.5 })).toThrow(
			`${key} is outside its numeric settings contract`,
		);
		expect(parseRuntimeSettingsPatch({ [key]: 2 })).toEqual({ [key]: 2 });
	},
);

test.each(["maxTokens", "maxIterations", "maxParallelAgents"])(
	"%s rejects fractional config values",
	key => {
		const warnings: string[] = [];
		const validated = validateConfig(
			{ [key]: 1.5 },
			warnings,
		) as unknown as Record<string, unknown>;
		expect(warnings).toEqual([`"${key}" must be a safe integer.`]);
		expect(validated[key]).toBeUndefined();
	},
);

test.each([["legroom", { legroomEnabled: true }]] as const)(
	"cfg:// applies %s mode to the running session",
	async (name, patch) => {
		const { host, patches } = liveHost({ [`${name}.mode`]: "off" });
		const handler = new CfgProtocolHandler(host);

		const result = await handler.write(url(`cfg://${name}/mode`), "sdk");

		expect(result).toContain(`Set ${name}.mode = "sdk" for this session`);
		expect(patches).toEqual([patch]);
	},
);

test("cfg:// does not call an unset value a session override", async () => {
	const { host } = liveHost({ rtkProxyEnabled: false });
	const handler = new CfgProtocolHandler(host);

	const { content } = await handler.resolve(url("cfg://rtkProxyEnabled"));

	expect(content).toContain("source: default");
});

test("cfg:// still reports a session write over an unset value", async () => {
	const live: Record<string, unknown> = { rtkProxyEnabled: false };
	const { host } = liveHost(live);
	const handler = new CfgProtocolHandler(host);

	await handler.write(url("cfg://rtkProxyEnabled"), "true");
	live.rtkProxyEnabled = true;
	const { content } = await handler.resolve(url("cfg://rtkProxyEnabled"));

	expect(content).toContain("source: session override");
});
