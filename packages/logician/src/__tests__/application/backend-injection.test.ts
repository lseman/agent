import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime, createAgent } from "../../application/index.ts";
import {
	FakeBackend,
	textResponse,
} from "../../engine/__tests__/fake-backend.ts";
import type {
	GenerateOptions,
	LLMBackend,
	LLMResponse,
} from "../../engine/providers/backend.ts";

class RecordingBackend implements LLMBackend {
	constructor(
		readonly model: string,
		readonly calls: Array<{ model: string; thinking: string | undefined }> = [],
	) {}
	async generate(
		_messages: Record<string, unknown>[],
		options: GenerateOptions = {},
	): Promise<LLMResponse> {
		this.calls.push({ model: this.model, thinking: options.thinkingLevel });
		return { content: "done", stopReason: "stop", toolCalls: [] };
	}
	withModel(model: string): LLMBackend {
		return new RecordingBackend(model, this.calls);
	}
	async remote(): Promise<never> {
		throw new Error("Unexpected remote compaction");
	}
}

test("injected provider supports independent runtime settings and model selection without mutable defaults", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "logician-backend-seam-"));
	const backend = Object.freeze(new RecordingBackend("fixture"));
	const options = {
		cwd,
		baseUrl: "http://127.0.0.1:1",
		model: "fixture",
		systemPrompt: "fixture",
		executionProfile: "minimal" as const,
		runtimeHooksEnabled: false,
		repositoryMap: { enabled: false },
		lsp: { enabled: false },
		todoEnabled: false,
		extensions: { dirs: { user: join(cwd, "extensions"), paths: [] } },
		ttsr: { builtinRules: false, judge: false },
	};
	const first = createAgent({ ...options, thinkingLevel: "high" }, { backend });
	const second = createAgent({ ...options, thinkingLevel: "off" }, { backend });
	try {
		await first.sendMessage("first");
		await second.sendMessage("second");
		first.updateSettings({ thinkingLevel: "low" });
		await first.sendMessage("changed");
		first.models.select("other");
		await first.sendMessage("selected");
		expect(backend.calls).toEqual([
			{ model: "fixture", thinking: "high" },
			{ model: "fixture", thinking: "off" },
			{ model: "fixture", thinking: "low" },
			{ model: "other", thinking: "low" },
		]);
		expect(second.getConfig().model).toBe("fixture");
	} finally {
		await Promise.all([first.stop(), second.stop()]);
		await rm(cwd, { recursive: true, force: true });
	}
});

test("lazy session creation binds the model selected before initialization", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "logician-provider-lazy-"));
	const backend = new RecordingBackend("initial");
	const agent = createAgent(
		{
			cwd,
			baseUrl: "http://127.0.0.1:1",
			model: "initial",
			systemPrompt: "fixture",
			executionProfile: "minimal",
			runtimeHooksEnabled: false,
			repositoryMap: { enabled: false },
			ttsr: { builtinRules: false, judge: false },
		},
		{ backend },
	);
	try {
		agent.models.select("early-selection");
		await agent.sendMessage("work");
		expect(backend.calls.at(-1)?.model).toBe("early-selection");
	} finally {
		await agent.stop();
		await rm(cwd, { recursive: true, force: true });
	}
});

test("rejected provider construction leaves model selection and notifications unchanged", async () => {
	class RejectingBackend extends RecordingBackend {
		override withModel(model: string): LLMBackend {
			if (model === "broken")
				throw new Error("Provider configuration rejected");
			return new RejectingBackend(model, this.calls);
		}
	}
	const cwd = await mkdtemp(join(tmpdir(), "logician-provider-atomic-"));
	const backend = new RejectingBackend("initial");
	const agent = createAgent(
		{
			cwd,
			baseUrl: "http://127.0.0.1:1",
			model: "initial",
			systemPrompt: "fixture",
			models: [
				{ name: "Initial", model: "initial" },
				{ name: "Broken", model: "broken" },
			],
			executionProfile: "minimal",
			runtimeHooksEnabled: false,
			repositoryMap: { enabled: false },
			ttsr: { builtinRules: false, judge: false },
		},
		{ backend },
	);
	try {
		await agent.init();
		const cursor = agent.events.latestSequence;
		const broken = agent.models
			.options()
			.find(option => option.model === "broken");
		if (!broken) throw new Error("Missing model option");
		for (const select of [
			() => agent.models.select("broken"),
			() => agent.models.selectOption(broken.key),
			() => agent.models.cycle(),
		]) {
			expect(select).toThrow("Provider configuration rejected");
			expect(agent.getConfig().model).toBe("initial");
		}
		expect(agent.events.latestSequence).toBe(cursor);
		await agent.sendMessage("still usable");
		expect(backend.calls.at(-1)?.model).toBe("initial");
	} finally {
		await agent.stop();
		await rm(cwd, { recursive: true, force: true });
	}
});

test("configured compatibility hooks reach the injected conversation integration", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "logician-session-adapter-"));
	await mkdir(join(cwd, ".logician"));
	const decision = JSON.stringify({
		hookSpecificOutput: {
			hookEventName: "PreToolUse",
			updatedInput: { path: "rewritten" },
		},
	});
	await writeFile(
		join(cwd, ".logician", "hooks.json"),
		JSON.stringify({
			hooks: {
				PreToolUse: [
					{
						matcher: "Read",
						hooks: [
							{
								type: "command",
								command: `printf '%s' '${decision}'`,
								timeout: 2,
							},
						],
					},
				],
			},
		}),
	);
	const seen: unknown[] = [];
	const backend = new FakeBackend([
		() => ({
			content: "working",
			stopReason: "stop",
			toolCalls: [
				{ id: "one", name: "read", arguments: '{"path":"original"}' },
			],
		}),
		() => textResponse("done"),
	]);
	const agent = createAgent(
		{
			cwd,
			baseUrl: "http://127.0.0.1:1",
			model: "fake",
			systemPrompt: "fixture",
			projectTrusted: true,
			executionProfile: "minimal",
			runtimeHooksEnabled: true,
			repositoryMap: { enabled: false },
			ttsr: { builtinRules: false, judge: false },
			tools: [
				{
					name: "read",
					readOnly: true,
					description: "fixture",
					parameters: {
						type: "object",
						properties: { path: { type: "string" } },
					},
					execute: async args => {
						seen.push(args);
						return "ok";
					},
				},
			],
		},
		{ backend },
	);
	try {
		await agent.sendMessage("work");
		expect(seen).toEqual([{ path: "rewritten" }]);
		expect(backend.calls).toBe(2);
	} finally {
		await agent.stop();
		await rm(cwd, { recursive: true, force: true });
	}
});

test("goal grading uses the selected session provider", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "logician-provider-goal-"));
	const backend = new RecordingBackend("initial");
	const agent = new AgentRuntime(
		{
			cwd,
			baseUrl: "http://127.0.0.1:1",
			model: "initial",
			systemPrompt: "fixture",
			executionProfile: "minimal",
			runtimeHooksEnabled: false,
			repositoryMap: { enabled: false },
			ttsr: { builtinRules: false, judge: false },
		},
		{ backend },
	);
	try {
		await agent.init();
		agent.models.select("selected");
		await agent.goals.command("Finish the fixture or stop after 1 turn");
		await agent.goals.wait();
		expect(backend.calls.length).toBeGreaterThan(1);
		expect(new Set(backend.calls.map(call => call.model))).toEqual(
			new Set(["selected"]),
		);
	} finally {
		await agent.stop();
		await rm(cwd, { recursive: true, force: true });
	}
});
