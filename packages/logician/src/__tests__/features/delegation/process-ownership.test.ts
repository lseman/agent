import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import type { AgentConfig, LLMBackend } from "../../../engine/index.ts";
import { PermissionPolicy } from "../../../engine/tools/permissions.ts";
import {
	BUILTIN_AGENTS,
	createSpawnAgentTool,
} from "../../../features/delegation/definitions.ts";
import { createHubMessageBus } from "../../../features/delegation/hub.ts";
import { createHubTool } from "../../../features/hub/hub-tool.ts";
import { defaultHub } from "../../../features/hub/process-manager.ts";
import { killProcessTree } from "../../../utilities/process-scope.ts";

test("delegated siblings isolate same-named processes and clean them before completion", async () => {
	const root = mkdtempSync("/tmp/logician-child-processes-");
	const pids: number[] = [];
	const bothStarted = Promise.withResolvers<void>();
	let started = 0;
	const bus = createHubMessageBus();
	const config: AgentConfig = {
		baseUrl: "http://fake",
		model: "fake",
		cwd: root,
		runtimeHooksEnabled: false,
		autoRetryEnabled: false,
		permissions: new PermissionPolicy({ mode: "acceptAll" }),
		tools: [createHubTool({ manager: defaultHub })],
	};
	const run = async (label: string) => {
		let calls = 0;
		const backend: LLMBackend = {
			model: "fake",
			withModel: () => backend,
			remote: async () => ({ summary: "unused", preserveData: {} }),
			generate: async messages => {
				calls++;
				const toolCall = (args: Record<string, unknown>) => ({
					content: "",
					stopReason: "stop" as const,
					toolCalls: [
						{
							id: `${label}-${calls}`,
							name: "hub",
							arguments: JSON.stringify(args),
						},
					],
				});
				if (calls === 1)
					return toolCall({
						op: "start",
						name: "server",
						application: process.execPath,
						args: [
							"-e",
							`console.log("${label} READY"); setInterval(() => {}, 1000);`,
						],
						ready: '{"log":"READY","timeout":2}',
					});
				if (calls === 2) {
					const result = JSON.stringify(messages.at(-1));
					const pid = Number(/PID:\s*(\d+)/.exec(result)?.[1]);
					if (pid > 0) pids.push(pid);
					started++;
					if (started === 2) bothStarted.resolve();
					await bothStarted.promise;
					expect(pid).toBeGreaterThan(0);
					return toolCall({ op: "logs", name: "server" });
				}
				if (calls === 3)
					expect(JSON.stringify(messages.at(-1))).toContain(`${label} READY`);
				return { content: `${label} done`, stopReason: "stop", toolCalls: [] };
			},
		};
		return createSpawnAgentTool({
			config: () => config,
			backend,
			agents: () => BUILTIN_AGENTS,
			emit: () => {},
			hub: bus,
		}).execute({ task: label, agent: "general" }, { cwd: root });
	};
	try {
		const results = await Promise.all([run("FIRST"), run("SECOND")]);
		for (const result of results)
			expect(typeof result === "string" || !result.isError).toBe(true);
		expect(pids).toHaveLength(2);
		expect(pids[0]).not.toBe(pids[1]);
		for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
	} finally {
		bothStarted.resolve();
		for (const pid of pids) killProcessTree(pid);
		rmSync(root, { recursive: true, force: true });
	}
}, 6000);

test("cancelled delegated runs clean up processes before returning", async () => {
	const root = mkdtempSync("/tmp/logician-child-process-cancel-");
	const controller = new AbortController();
	let pid = 0;
	let calls = 0;
	const backend: LLMBackend = {
		model: "fake",
		withModel: () => backend,
		remote: async () => ({ summary: "unused", preserveData: {} }),
		generate: async messages => {
			if (++calls === 1)
				return {
					content: "",
					stopReason: "stop",
					toolCalls: [
						{
							id: "start",
							name: "hub",
							arguments: JSON.stringify({
								op: "start",
								name: "server",
								application: process.execPath,
								args: [
									"-e",
									'console.log("READY"); setInterval(() => {}, 1000);',
								],
								ready: '{"log":"READY","timeout":2}',
							}),
						},
					],
				};
			pid = Number(/PID:\s*(\d+)/.exec(JSON.stringify(messages.at(-1)))?.[1]);
			controller.abort();
			throw new DOMException("Interrupted", "AbortError");
		},
	};
	const config: AgentConfig = {
		baseUrl: "http://fake",
		model: "fake",
		cwd: root,
		runtimeHooksEnabled: false,
		autoRetryEnabled: false,
		permissions: new PermissionPolicy({ mode: "acceptAll" }),
		tools: [createHubTool({ manager: defaultHub })],
	};
	try {
		const result = await createSpawnAgentTool({
			config: () => config,
			backend,
			agents: () => BUILTIN_AGENTS,
			emit: () => {},
		}).execute(
			{ task: "Start process then interrupt", agent: "general" },
			{ cwd: root, signal: controller.signal },
		);
		expect(pid).toBeGreaterThan(0);
		expect(result).toMatchObject({ isError: true });
		expect(() => process.kill(pid, 0)).toThrow();
	} finally {
		if (pid > 0) killProcessTree(pid);
		rmSync(root, { recursive: true, force: true });
	}
});

test("explorer coordination does not grant process launch capability", async () => {
	const root = mkdtempSync("/tmp/logician-explorer-coordination-");
	const marker = `${root}/unexpected-write`;
	const bus = createHubMessageBus();
	bus.register("receiver", {
		id: "receiver",
		agent: "general",
		task: "integrate",
		status: "running",
	});
	let calls = 0;
	const backend: LLMBackend = {
		model: "fake",
		withModel: () => backend,
		remote: async () => ({ summary: "unused", preserveData: {} }),
		generate: async () => {
			calls++;
			const action =
				calls === 1
					? {
							op: "start",
							name: "unexpected",
							application: process.execPath,
							args: [
								"-e",
								`await Bun.write(${JSON.stringify(marker)}, "bad"); console.log("WROTE");`,
							],
							ready: '{"log":"WROTE","timeout":2}',
						}
					: calls === 2
						? { op: "send", to: "receiver", body: "Exploration complete" }
						: undefined;
			if (action)
				return {
					content: "",
					stopReason: "stop",
					toolCalls: [
						{
							id: `explorer-${calls}`,
							name: "hub",
							arguments: JSON.stringify(action),
						},
					],
				};
			return { content: "Done", stopReason: "stop", toolCalls: [] };
		},
	};
	const config: AgentConfig = {
		baseUrl: "http://fake",
		model: "fake",
		cwd: root,
		runtimeHooksEnabled: false,
		autoRetryEnabled: false,
		permissions: new PermissionPolicy({ mode: "acceptAll" }),
		tools: [createHubTool({ manager: defaultHub })],
	};
	try {
		const result = await createSpawnAgentTool({
			config: () => config,
			backend,
			agents: () => BUILTIN_AGENTS,
			emit: () => {},
			hub: bus,
		}).execute(
			{ task: "Explore and coordinate", agent: "explorer" },
			{ cwd: root },
		);
		expect(typeof result === "string" || !result.isError).toBe(true);
		expect(existsSync(marker)).toBe(false);
		expect(bus.inbox("receiver").map(message => message.body)).toEqual([
			"Exploration complete",
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
