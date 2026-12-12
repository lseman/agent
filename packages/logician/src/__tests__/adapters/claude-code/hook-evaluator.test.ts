import { expect, test } from "bun:test";
import { createHookEvaluator } from "../../../adapters/claude-code/hooks/evaluator.ts";
import {
	buildHookInput,
	executeLoadedHook,
} from "../../../adapters/claude-code/hooks/index.ts";
import {
	FakeBackend,
	textResponse,
} from "../../../engine/__tests__/fake-backend.ts";

test("prompt hooks evaluate their JSON input rather than injecting the check as guidance", async () => {
	const backend = new FakeBackend([
		(messages, options) => {
			expect(String(messages.at(-1)?.content)).toContain('"prompt":"hello"');
			expect(options.tools).toEqual([]);
			return textResponse('{"ok":false,"reason":"run tests first"}');
		},
	]);
	const evaluate = createHookEvaluator({
		config: () => ({ baseUrl: "http://fake", model: "fake" }),
		backend: () => backend,
		tools: () => [],
	});
	const result = await executeLoadedHook(
		{
			pluginId: "prompt",
			pluginName: "prompt",
			pluginDir: process.cwd(),
			eventType: "UserPromptSubmit",
			definition: { hooks: [{ type: "prompt", prompt: "Check $ARGUMENTS" }] },
		},
		"UserPromptSubmit",
		buildHookInput("UserPromptSubmit", { prompt: "hello" }),
		{ evaluate },
	);
	expect(result.decision).toBe("block");
	expect(result.reason).toBe("run tests first");
	expect(result.additional_contexts).toEqual([]);
});

test("agent checks can inspect evidence and do not expose mutation tools or re-enter hooks", async () => {
	let reads = 0;
	const backend = new FakeBackend([
		(_messages, options) => {
			expect(options.tools).toHaveLength(1);
			return {
				content: "checking",
				toolCalls: [{ id: "check", name: "read", arguments: "{}" }],
				stopReason: "stop",
			};
		},
		messages => {
			expect(JSON.stringify(messages)).toContain("evidence");
			return textResponse('{"ok":true}');
		},
	]);
	const evaluate = createHookEvaluator({
		config: () => ({
			baseUrl: "http://fake",
			model: "fake",
			hooks: {
				beforeToolCall: () => {
					throw new Error("must not recurse");
				},
			},
		}),
		backend: () => backend,
		tools: () => [
			{
				name: "read",
				description: "read",
				parameters: {},
				execute: async () => {
					reads++;
					return "evidence";
				},
			},
			{
				name: "write",
				description: "write",
				parameters: {},
				execute: async () => {
					throw new Error("mutation must not run");
				},
			},
		],
	});
	expect(
		await evaluate(
			{ type: "agent", prompt: "Inspect the evidence." },
			"{}",
			new AbortController().signal,
		),
	).toEqual({ ok: true });
	expect(reads).toBe(1);
});

test("a failed model check is diagnosed without discarding other command decisions", async () => {
	const result = await executeLoadedHook(
		{
			pluginId: "mixed",
			pluginName: "mixed",
			pluginDir: process.cwd(),
			eventType: "PreToolUse",
			definition: {
				hooks: [
					{ type: "prompt", prompt: "check" },
					{
						type: "command",
						command:
							'echo \'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny"}}\'',
					},
				],
			},
		},
		"PreToolUse",
		"{}",
		{
			evaluate: async () => {
				throw new Error("model unavailable");
			},
		},
	);
	expect(result.permission_decision).toBe("deny");
	expect(result.errors[0]).toContain("model unavailable");
});

test("an already-aborted check never invokes the evaluator", async () => {
	let evaluated = false;
	const result = await executeLoadedHook(
		{
			pluginId: "cancelled",
			pluginName: "cancelled",
			pluginDir: process.cwd(),
			eventType: "Stop",
			definition: { hooks: [{ type: "prompt", prompt: "check" }] },
		},
		"Stop",
		"{}",
		{
			signal: AbortSignal.abort(),
			evaluate: async () => {
				evaluated = true;
				return { ok: true };
			},
		},
	);
	expect(evaluated).toBe(false);
	expect(result.errors).toHaveLength(1);
});

test("model hook arguments preserve dollar replacement sequences literally", async () => {
	const input = "$& $$ $` $' $ARGUMENTS";
	const backend = new FakeBackend([
		messages => {
			expect(messages.at(-1)?.content).toBe(`Check ${input} then ${input}`);
			return textResponse('{"ok":true}');
		},
	]);
	const evaluate = createHookEvaluator({
		config: () => ({ model: "fake", baseUrl: "http://fake" }),
		backend: () => backend,
		tools: () => [],
	});
	await evaluate(
		{ type: "prompt", prompt: "Check $ARGUMENTS then $ARGUMENTS" },
		input,
		new AbortController().signal,
	);
});
