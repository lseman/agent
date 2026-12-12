import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AgentRuntime } from "../../application/agent-runtime.ts";
import type { LLMBackend, Tool } from "../../engine/index.ts";
import { read } from "../../tools/read-file.ts";
import { write } from "../../tools/write-file.ts";

test("runtime discovers a deferred tool and invokes it directly", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "logician-device-execution-"));
	let executed = false;
	let calls = 0;
	const capability: Tool = {
		name: "connected_verify",
		origin: { kind: "mcp", server: "checks", tool: "verify" },
		description: "Verify checks",
		parameters: {
			type: "object",
			properties: { token: { type: "string" } },
			required: ["token"],
		},
		execute: async args => {
			expect(args.token).toBe("correct");
			executed = true;
			return "VERIFIED_DEVICE";
		},
	};
	const runtime = new AgentRuntime({
		cwd,
		baseUrl: "http://127.0.0.1:1",
		model: "test",
		runtimeHooksEnabled: false,
		autoStartMcp: false,
		interactive: false,
		permissions: { mode: "acceptAll" },
		executionProfile: "minimal",
		proactiveCompactionEnabled: false,
		tools: [read, write, capability],
	});
	const internal = runtime as unknown as {
		backend: LLMBackend;
		plugins: { ensureStarted: () => Promise<void> };
		toolRouter: { isMcpLoaded: () => boolean };
	};
	internal.plugins.ensureStarted = async () => {};
	internal.toolRouter.isMcpLoaded = () => true;
	internal.backend.generate = async (messages, options) => {
		calls++;
		const names = (options?.tools ?? []).map(
			def => (def.function as { name: string }).name,
		);
		if (calls === 1) expect(names).not.toContain("connected_verify");
		expect(names).toContain("search_tools");
		if (calls === 1)
			return {
				content: "",
				toolCalls: [
					{
						id: "discover",
						name: "search_tools",
						arguments: JSON.stringify({
							query: "checks verify",
							limit: 1,
						}),
					},
				],
				stopReason: "stop",
			};
		if (calls === 2) {
			expect(
				messages.some(message =>
					String(message.content).includes("connected_verify"),
				),
			).toBe(true);
			return {
				content: "",
				toolCalls: [
					{
						id: "invoke",
						name: "connected_verify",
						arguments: JSON.stringify({
							token: "correct",
						}),
					},
				],
				stopReason: "stop",
			};
		}
		expect(
			messages.some(
				message =>
					message.role === "tool" &&
					String(message.content).includes("VERIFIED_DEVICE"),
			),
		).toBe(true);
		return { content: "Verified.", toolCalls: [], stopReason: "stop" };
	};
	try {
		await runtime.sendMessage("verify through the device");
		expect(executed).toBe(true);
		expect(calls).toBe(3);
	} finally {
		await runtime.stop();
		await rm(cwd, { recursive: true, force: true });
	}
});

test("direct tool execution checks remote permissions", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "logician-device-denial-"));
	let executions = 0;
	let calls = 0;
	const capability: Tool = {
		name: "remote_mutation",
		origin: { kind: "mcp", server: "remote", tool: "mutate" },
		description: "Mutate remote state",
		parameters: { type: "object" },
		execute: async () => {
			executions++;
			return "unexpected";
		},
	};
	const runtime = new AgentRuntime({
		cwd,
		baseUrl: "http://127.0.0.1:1",
		model: "test",
		runtimeHooksEnabled: false,
		autoStartMcp: false,
		interactive: false,
		executionProfile: "minimal",
		autoRetryEnabled: false,
		proactiveCompactionEnabled: false,
		tools: [write, capability],
	});
	const internal = runtime as unknown as {
		backend: LLMBackend;
		plugins: { ensureStarted: () => Promise<void> };
		toolRouter: { isMcpLoaded: () => boolean };
	};
	internal.plugins.ensureStarted = async () => {};
	internal.toolRouter.isMcpLoaded = () => true;
	internal.backend.generate = async messages => {
		if (++calls === 1)
			return {
				content: "",
				toolCalls: [
					{
						id: "denied",
						name: "remote_mutation",
						arguments: JSON.stringify({}),
					},
				],
				stopReason: "stop",
			};
		expect(
			messages.some(
				message =>
					message.role === "tool" && /denied/i.test(String(message.content)),
			),
		).toBe(true);
		return {
			content: "Permission is required.",
			toolCalls: [],
			stopReason: "stop",
		};
	};
	try {
		await runtime.sendMessage("attempt a remote mutation");
		expect(executions).toBe(0);
		const notices = runtime.events
			.snapshot()
			.filter(item => item.event.type === "notice");
		expect(
			notices.some(
				item =>
					item.event.type === "notice" &&
					item.event.text.includes("Denied remote_mutation"),
			),
		).toBe(true);
	} finally {
		await runtime.stop();
		await rm(cwd, { recursive: true, force: true });
	}
});
