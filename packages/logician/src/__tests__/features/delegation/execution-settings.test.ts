import { expect, test } from "bun:test";
import type {
	AgentConfig,
	AgentEvent,
	LLMBackend,
	Tool,
} from "../../../engine/index.ts";
import {
	BUILTIN_AGENTS,
	createSpawnAgentTool,
} from "../../../features/delegation/definitions.ts";

const noop: Tool = {
	name: "noop",
	description: "No operation",
	readOnly: true,
	parameters: { type: "object", properties: {} },
	execute: async () => "ok",
};

for (const [profile, continuation, expectedCalls] of [
	["autonomous", true, 2],
	["autonomous", false, 1],
	["minimal", true, 1],
] as const) {
	test(`delegated ${profile} continuation=${continuation} uses the configured stop policy`, async () => {
		let calls = 0;
		const events: AgentEvent[] = [];
		const backend: LLMBackend = {
			model: "fake",
			withModel: () => backend,
			remote: async () => ({ summary: "unused", preserveData: {} }),
			generate: async () => ({
				content: ++calls === 1 ? "Partial work" : "Done",
				toolCalls: [],
				stopReason: calls === 1 ? "length" : "stop",
			}),
		};
		const config: AgentConfig = {
			baseUrl: "http://fake",
			model: "fake",
			tools: [noop],
			runtimeHooksEnabled: false,
			autoRetryEnabled: false,
			executionProfile: profile,
			continuationEnabled: continuation,
			proactiveCompactionEnabled: false,
			verifiedStopEnabled: false,
		};
		const result = await createSpawnAgentTool({
			config: () => config,
			backend,
			agents: () => BUILTIN_AGENTS,
			emit: event => events.push(event),
		}).execute({ task: "Produce a complete response" }, {});
		expect(typeof result === "string" ? result : result.content).toContain(
			expectedCalls === 2 ? "Done" : "Partial work",
		);
		expect(calls).toBe(expectedCalls);
		const interventions = events.filter(
			event =>
				event.type === "subagent_event" &&
				event.event.type === "harness_intervention",
		);
		expect(interventions.length > 0).toBe(expectedCalls === 2);
	});
}

for (const limit of [1, 2]) {
	test(`delegated parallel tools honor parent concurrency ${limit}`, async () => {
		let active = 0;
		let peak = 0;
		let executed = 0;
		let calls = 0;
		const probe: Tool = {
			name: "probe",
			description: "Measure concurrency",
			readOnly: true,
			parameters: {
				type: "object",
				properties: { index: { type: "integer" } },
			},
			execute: async () => {
				active++;
				peak = Math.max(peak, active);
				await Bun.sleep(10);
				active--;
				executed++;
				return "ok";
			},
		};
		const backend: LLMBackend = {
			model: "fake",
			withModel: () => backend,
			remote: async () => ({ summary: "unused", preserveData: {} }),
			generate: async () =>
				++calls === 1
					? {
							content: "",
							stopReason: "stop",
							toolCalls: Array.from({ length: 4 }, (_, index) => ({
								id: `probe-${index}`,
								name: "probe",
								arguments: JSON.stringify({ index }),
							})),
						}
					: { content: "Done", stopReason: "stop", toolCalls: [] },
		};
		const config: AgentConfig = {
			baseUrl: "http://fake",
			model: "fake",
			tools: [probe],
			runtimeHooksEnabled: false,
			autoRetryEnabled: false,
			toolExecution: "parallel",
			maxParallelTools: limit,
		};
		await createSpawnAgentTool({
			config: () => config,
			backend,
			agents: () => BUILTIN_AGENTS,
			emit: () => {},
		}).execute({ task: "Run all probes" }, {});
		expect(executed).toBe(4);
		expect(peak).toBe(limit);
	});
}
