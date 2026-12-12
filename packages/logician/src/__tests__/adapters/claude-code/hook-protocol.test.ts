import { test } from "bun:test";
import assert from "node:assert/strict";
import { createClaudeCodeHookLayer } from "../../../adapters/claude-code/hooks/adapter.ts";
import {
	buildHookInput,
	executeLoadedHook,
	type HookEventType,
	parseHookResponse,
} from "../../../adapters/claude-code/hooks/index.ts";

const identity = {
	enabled: true,
	sessionId: "session",
	transcriptPath: "/tmp/transcript",
	cwd: process.cwd(),
	getMatcherValue: () => "Bash",
};
const call = {
	toolCall: { id: "call-1", name: "bash", arguments: "{}" },
	args: { command: "original" },
	iteration: 1,
};

test("Claude input rewrites reach the native hook and ask uses the rewritten arguments", async () => {
	const parsed = parseHookResponse(
		JSON.stringify({
			hookSpecificOutput: {
				hookEventName: "PreToolUse",
				permissionDecision: "ask",
				updatedInput: { command: "rewritten" },
			},
		}),
	);
	let asked = 0;
	const layer = createClaudeCodeHookLayer({
		...identity,
		runHookEvent: async (_event, payload) => {
			assert.equal(payload?.tool_name, "Bash");
			assert.equal(payload?.tool_use_id, "call-1");
			return { ...parsed };
		},
		onPermissionRequest: async ({ args }) => {
			asked++;
			assert.deepEqual(args, { command: "rewritten" });
			return "allow";
		},
	});
	assert.deepEqual(await layer.hooks?.beforeToolCall?.(call), {
		args: { command: "rewritten" },
	});
	assert.equal(asked, 1);
	const noHandler = createClaudeCodeHookLayer({
		...identity,
		runHookEvent: async () => ({ ...parsed }),
	});
	assert.equal((await noHandler.hooks?.beforeToolCall?.(call))?.isError, true);
});

test("UserPromptSubmit honors top-level blocking alongside hook-specific context", async () => {
	const parsed = parseHookResponse(
		JSON.stringify({
			decision: "block",
			reason: "prompt rejected",
			hookSpecificOutput: {
				hookEventName: "UserPromptSubmit",
				additionalContext: "context",
			},
		}),
	);
	const layer = createClaudeCodeHookLayer({
		...identity,
		runHookEvent: async () => ({ ...parsed }),
	});
	await assert.rejects(layer.userPromptMessages("hello"), /prompt rejected/);
});

for (const event of [
	"PreToolUse",
	"UserPromptSubmit",
	"Stop",
	"PostToolUse",
] as const) {
	test(`exit 2 maps to the ${event} decision contract`, async () => {
		const result = await executeLoadedHook(
			{
				pluginId: "test",
				pluginName: "test",
				pluginDir: process.cwd(),
				eventType: event,
				definition: {
					hooks: [
						{ type: "command", command: "echo 'hook reason' >&2; exit 2" },
					],
				},
			},
			event,
			buildHookInput(event, {}),
		);
		if (event === "PreToolUse")
			assert.equal(result.permission_decision, "deny");
		else if (event === "PostToolUse") {
			assert.equal(result.decision, undefined);
			assert.ok(result.additional_contexts.includes("hook reason"));
		} else assert.equal(result.decision, "block");
	});
}

test("Stop context alone does not force continuation, explicit blocks do", async () => {
	const active: unknown[] = [];
	let calls = 0;
	const layer = createClaudeCodeHookLayer({
		...identity,
		runHookEvent: async (_event, payload) => {
			active.push(payload?.stop_hook_active);
			return ++calls <= 2
				? { decision: "block", reason: "keep working" }
				: { additional_contexts: ["informational"] };
		},
	});
	const context = {
		messages: [],
		iteration: 1,
		assistantText: "done",
		stopReason: "stop" as const,
	};
	assert.equal((await layer.hooks?.getFollowUpMessages?.(context))?.length, 1);
	assert.equal((await layer.hooks?.getFollowUpMessages?.(context))?.length, 1);
	assert.deepEqual(await layer.hooks?.getFollowUpMessages?.(context), []);
	assert.deepEqual(active, [false, true, true]);
});

test("HTTP hooks POST the same JSON input as command hooks", async () => {
	const input = buildHookInput("PreToolUse", {
		tool_name: "Bash",
		tool_use_id: "call-1",
		tool_input: call.args,
	});
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async request => {
			assert.equal(request.method, "POST");
			assert.equal(request.headers.get("content-type"), "application/json");
			assert.equal(await request.text(), input);
			return Response.json({
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					updatedInput: { command: "http rewrite" },
				},
			});
		},
	});
	try {
		const event: HookEventType = "PreToolUse";
		const result = await executeLoadedHook(
			{
				pluginId: "http",
				pluginName: "http",
				pluginDir: process.cwd(),
				eventType: event,
				definition: { hooks: [{ type: "http", url: server.url.toString() }] },
			},
			event,
			input,
		);
		assert.deepEqual(result.updated_input, { command: "http rewrite" });
	} finally {
		server.stop(true);
	}
});

test("compaction payloads include the matching trigger and summary", () => {
	expectPayload(
		"PreCompact",
		{ trigger: "manual", custom_instructions: "preserve decisions" },
		{ trigger: "manual", custom_instructions: "preserve decisions" },
	);
	expectPayload(
		"PostCompact",
		{ trigger: "auto", compact_summary: "archive summary" },
		{ trigger: "auto", compact_summary: "archive summary" },
	);
	function expectPayload(
		event: HookEventType,
		input: Record<string, unknown>,
		expected: Record<string, unknown>,
	) {
		assert.deepEqual(JSON.parse(buildHookInput(event, input)), {
			session_id: "",
			transcript_path: "",
			cwd: process.cwd(),
			hook_event_name: event,
			...expected,
		});
	}
});

test("the native cancellation signal reaches every per-turn compatibility hook", async () => {
	const controller = new AbortController();
	const seen: string[] = [];
	const layer = createClaudeCodeHookLayer({
		...identity,
		runHookEvent: async (event, _payload, options) => {
			assert.equal(options?.signal, controller.signal);
			seen.push(event);
			return {};
		},
	});
	await layer.userPromptMessages("hello", controller.signal);
	await layer.hooks?.beforeToolCall?.(call, controller.signal);
	await layer.hooks?.afterToolCall?.(
		{ ...call, result: "ok", isError: false },
		controller.signal,
	);
	await layer.hooks?.getFollowUpMessages?.(
		{ messages: [], iteration: 1, assistantText: "done", stopReason: "stop" },
		controller.signal,
	);
	assert.deepEqual(seen, [
		"UserPromptSubmit",
		"PreToolUse",
		"PostToolUse",
		"Stop",
	]);
});
