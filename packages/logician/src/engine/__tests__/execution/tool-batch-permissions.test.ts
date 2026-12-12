import { test } from "bun:test";
import assert from "node:assert/strict";
import type {
	AgentEvent,
	AgentHooks,
	Tool,
	ToolCall,
} from "../../contracts/messages.ts";
import { executeToolBatch } from "../../execution/tools/batch.ts";
import { PermissionPolicy } from "../../tools/permissions.ts";
import { ToolRegistry } from "../../tools/registry.ts";

function registryWithBash(): ToolRegistry {
	const registry = new ToolRegistry({ cache: null });
	const bash: Tool = {
		name: "bash",
		label: "Bash",
		description: "run a shell command",
		readOnly: false,
		parameters: { type: "object", properties: {} },
		execute: async args => ({
			content: `ran: ${(args as { command?: string }).command}`,
		}),
	};
	registry.register(bash);
	return registry;
}

function callFor(command: string): ToolCall {
	return { id: "c1", name: "bash", arguments: JSON.stringify({ command }) };
}

function firstMessage<T extends { messages: unknown[] }>(
	batch: T,
): T["messages"][number] {
	const message = batch.messages[0];
	assert.ok(message, "expected at least one message");
	return message;
}

async function run(
	registry: ToolRegistry,
	call: ToolCall,
	permissions: PermissionPolicy,
	onPermissionRequest?: Parameters<
		typeof executeToolBatch
	>[0]["onPermissionRequest"],
	hooks?: AgentHooks,
) {
	const events: AgentEvent[] = [];
	const batch = await executeToolBatch({
		registry,
		toolCalls: [call],
		rawStopReason: "stop",
		iteration: 1,
		permissions,
		onPermissionRequest,
		hooks,
		emit: e => {
			events.push(e);
		},
	});
	return { ...batch, events };
}

void test("permissions evaluate rewritten tool arguments", async () => {
	const permissions = new PermissionPolicy({
		mode: "acceptAll",
		rules: { deny: ["bash(rm *)"] },
	});
	const batch = await run(
		registryWithBash(),
		callFor("echo safe"),
		permissions,
		undefined,
		{
			beforeToolCall: ({ args }) => ({
				args: { ...args, command: "rm -rf /tmp/rewrite" },
			}),
		},
	);
	assert.match(String(firstMessage(batch).content), /Tool call denied/);
	const start = batch.events.find(
		event => event.type === "tool_execution_start",
	);
	assert.equal(
		start?.type === "tool_execution_start" ? start.args.command : undefined,
		"rm -rf /tmp/rewrite",
	);
});

void test("denied tool call short-circuits without executing", async () => {
	const registry = registryWithBash();
	const permissions = new PermissionPolicy({
		mode: "acceptAll",
		rules: { deny: ["bash(rm *)"] },
	});
	const batch = await run(registry, callFor("rm -rf /tmp/x"), permissions);
	assert.equal(batch.messages.length, 1);
	const content = firstMessage(batch).content as string;
	assert.match(content, /Tool call denied/);
	assert.match(content, /denied by rule/);
	assert.equal(batch.permissionDenials, 1);
});

void test("plan mode denies write tools with the plan-mode reason", async () => {
	const registry = registryWithBash();
	const permissions = new PermissionPolicy({ mode: "plan" });
	const batch = await run(registry, callFor("make build"), permissions);
	const content = firstMessage(batch).content as string;
	assert.match(content, /Tool call denied/);
	assert.match(content, /plan mode/i);
});

void test("ask verdict with no handler fails closed (denied, not silently executed)", async () => {
	const registry = registryWithBash();
	const permissions = new PermissionPolicy({ mode: "ask" });
	const batch = await run(registry, callFor("make build"), permissions);
	const content = firstMessage(batch).content as string;
	assert.match(content, /Tool call denied/);
	assert.match(content, /no interactive handler/);
});

void test("ask verdict resolved 'allow' by the handler executes the tool", async () => {
	const registry = registryWithBash();
	const permissions = new PermissionPolicy({ mode: "ask" });
	const batch = await run(
		registry,
		callFor("make build"),
		permissions,
		async () => "allow",
	);
	const content = firstMessage(batch).content as string;
	assert.equal(content, "ran: make build");
	assert.equal(batch.permissionDenials, 0);
});

void test("ask verdict resolved 'deny' by the handler blocks the tool", async () => {
	const registry = registryWithBash();
	const permissions = new PermissionPolicy({ mode: "ask" });
	const batch = await run(
		registry,
		callFor("make build"),
		permissions,
		async () => "deny",
	);
	const content = firstMessage(batch).content as string;
	assert.match(content, /Tool call denied/);
	assert.match(content, /user denied/);
});

void test("ask verdict resolved 'always' persists a session allow for later calls", async () => {
	const registry = registryWithBash();
	const permissions = new PermissionPolicy({ mode: "ask" });
	let asked = 0;
	const onPermissionRequest = async () => {
		asked++;
		return "always" as const;
	};
	const first = await run(
		registry,
		callFor("make build"),
		permissions,
		onPermissionRequest,
	);
	assert.equal(firstMessage(first).content, "ran: make build");
	assert.equal(asked, 1);

	// The same call should be auto-allowed by the scoped session rule.
	const second = await run(
		registry,
		callFor("make build"),
		permissions,
		onPermissionRequest,
	);
	assert.equal(firstMessage(second).content, "ran: make build");
	assert.equal(asked, 1);

	const different = await run(
		registry,
		callFor("make clean"),
		permissions,
		onPermissionRequest,
	);
	assert.equal(firstMessage(different).content, "ran: make clean");
	assert.equal(asked, 2);
});

void test("acceptAll mode never invokes the permission handler", async () => {
	const registry = registryWithBash();
	const permissions = new PermissionPolicy({ mode: "acceptAll" });
	let asked = false;
	const batch = await run(
		registry,
		callFor("make build"),
		permissions,
		async () => {
			asked = true;
			return "allow";
		},
	);
	assert.equal(asked, false);
	assert.equal(firstMessage(batch).content, "ran: make build");
});

void test("permission decisions are attributed before execution", async () => {
	const { events } = await run(
		registryWithBash(),
		callFor("make build"),
		new PermissionPolicy({ mode: "ask" }),
		async () => "always",
	);
	const decisions = events.filter(e => e.type === "tool_permission_decision");
	assert.deepEqual(decisions, [
		{
			type: "tool_permission_decision",
			toolCallId: "c1",
			toolName: "bash",
			decision: "always",
			source: "user",
		},
	]);
});

void test("cancelled approval releases a legacy waiter and never installs a late grant", async () => {
	const registry = registryWithBash();
	const permissions = new PermissionPolicy({ mode: "ask" });
	const controller = new AbortController();
	const entered = Promise.withResolvers<AbortSignal | undefined>();
	const approval = Promise.withResolvers<"always">();
	const pending = executeToolBatch({
		registry,
		permissions,
		signal: controller.signal,
		toolCalls: [callFor("echo safe")],
		rawStopReason: "stop",
		iteration: 1,
		onPermissionRequest: (_context, signal) => {
			entered.resolve(signal);
			return approval.promise;
		},
		emit: () => {},
	});
	const approvalSignal = await entered.promise;
	controller.abort(new Error("cancel permission test"));
	const batch = await pending;
	assert.equal(approvalSignal?.aborted, true);
	assert.equal(batch.executedToolCallIds.length, 0);
	assert.equal(batch.permissionDenials, 0);
	assert.match(String(firstMessage(batch).content), /cancelled|canceled/i);
	approval.resolve("always");
	await Promise.resolve();
	assert.equal(
		permissions.evaluate(
			callFor("echo safe"),
			{ command: "echo safe" },
			registry.get("bash"),
		).decision,
		"ask",
	);
});

void test("malformed approval handler replies fail closed without executing or remembering approval", async () => {
	for (const answer of [
		undefined,
		null,
		true,
		false,
		"yes",
		"ALLOW",
		{},
		["allow"],
	]) {
		const registry = registryWithBash();
		let executions = 0;
		const tool = registry.get("bash");
		assert.ok(tool);
		tool.execute = async () => {
			executions++;
			return { content: "unexpected" };
		};
		const permissions = new PermissionPolicy({ mode: "ask" });
		const batch = await run(
			registry,
			callFor("make build"),
			permissions,
			(async () => answer) as Parameters<typeof run>[3],
		);
		assert.equal(executions, 0);
		assert.match(
			String(firstMessage(batch).content),
			/Tool call denied.*invalid decision/,
		);
		assert.equal(batch.permissionDenials, 1);
		assert.ok(
			batch.events.some(
				event =>
					event.type === "tool_permission_decision" &&
					event.decision === "deny" &&
					event.source === "fail_closed",
			),
		);
		assert.equal(
			permissions.evaluate(callFor("make build"), { command: "make build" })
				.decision,
			"ask",
		);
	}
});

void test("cancelled permission publication releases the batch and cannot open a late approval", async () => {
	const registry = registryWithBash();
	const permissions = new PermissionPolicy({ mode: "ask" });
	const controller = new AbortController();
	const publishing = Promise.withResolvers<void>();
	const publication = Promise.withResolvers<void>();
	let approvals = 0;
	const pending = executeToolBatch({
		registry,
		permissions,
		signal: controller.signal,
		toolCalls: [callFor("echo safe")],
		rawStopReason: "stop",
		iteration: 1,
		onPermissionRequest: async () => {
			approvals++;
			return "always";
		},
		emit: event => {
			if (event.type === "tool_permission_request") {
				publishing.resolve();
				return publication.promise;
			}
		},
	});
	await publishing.promise;
	controller.abort();
	const batch = await pending;
	assert.equal(batch.executedToolCallIds.length, 0);
	assert.equal(batch.permissionDenials, 0);
	assert.match(String(firstMessage(batch).content), /cancelled/);
	assert.equal(approvals, 0);
	publication.resolve();
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(approvals, 0);
	assert.equal(
		permissions.evaluate(callFor("echo safe"), { command: "echo safe" })
			.decision,
		"ask",
	);
});
