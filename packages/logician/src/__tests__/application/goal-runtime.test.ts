import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AgentRuntime } from "../../application/agent-runtime.ts";
import { AgentSession } from "../../engine/agent/agent-session.ts";
import type { LLMBackend } from "../../engine/index.ts";

test("public /goal dispatch runs a real tool turn and evaluates canonical tool evidence through the configured backend", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "logician-goal-runtime-"));
	const runtime = new AgentRuntime({
		cwd,
		baseUrl: "http://127.0.0.1:1",
		model: "test",
		runtimeHooksEnabled: false,
		autoStartMcp: false,
	});
	const entered = Promise.withResolvers<void>();
	let verified = false;
	let calls = 0;
	const backend: LLMBackend = {
		model: "test",
		withModel: () => backend,
		remote: async () => ({ summary: "unused", preserveData: {} }),
		generate: async (messages, options) => {
			expect(options?.signal).toBeDefined();
			calls++;
			if (calls === 1)
				return {
					content: "",
					toolCalls: [{ id: "verify-1", name: "verify", arguments: "{}" }],
					stopReason: "stop",
				};
			if (calls === 2)
				return {
					content: "Verified the result.",
					toolCalls: [],
					stopReason: "stop",
				};
			const evidence = messages.at(-1)?.content;
			expect(typeof evidence).toBe("string");
			expect(String(evidence)).toContain("CHECKS_PASSED");
			expect(String(evidence)).not.toContain("[object Object]");
			expect(options?.timeoutMs).toBe(15000);
			entered.resolve();
			return {
				content: "YES: verification tool passed",
				toolCalls: [],
				stopReason: "stop",
			};
		},
	};
	const session = new AgentSession({
		cwd,
		backend,
		config: {
			cwd,
			baseUrl: "local",
			model: "test",
			executionProfile: "minimal",
			proactiveCompactionEnabled: false,
			runtimeHooksEnabled: false,
			tools: [
				{
					name: "verify",
					description: "verify",
					parameters: { type: "object", properties: {} },
					execute: async () => {
						verified = true;
						return "CHECKS_PASSED";
					},
				},
			],
		},
	});
	const internal = runtime as unknown as {
		sessions: { replace: (session: AgentSession) => void };
		backend: LLMBackend;
		plugins: { ensureStarted: () => Promise<void> };
		toolRouter: { isMcpLoaded: () => boolean };
	};
	internal.sessions.replace(session);
	internal.backend.generate = backend.generate;
	internal.plugins.ensureStarted = async () => {};
	internal.toolRouter.isMcpLoaded = () => true;
	try {
		runtime.sendSlash("/goal run verification or stop after 2 turns");
		await entered.promise;
		await runtime.goals.wait();
		expect(verified).toBe(true);
		expect(calls).toBe(3);
		expect(runtime.goals.tracker.getState()?.status).toBe("achieved");
		expect(runtime.isActive()).toBe(false);
		runtime.sendSlash("/auto on");
		expect(runtime.getSettingsData().executionProfile).toBe("autonomous");
		runtime.sendSlash("/sandbox profile none");
		expect(runtime.getSandboxMode()).toBe("none");
	} finally {
		await runtime.stop();
		await rm(cwd, { recursive: true, force: true });
	}
});
