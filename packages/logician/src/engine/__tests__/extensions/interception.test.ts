import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExtensionRunner } from "../../extensions/runner.ts";
import { HookBus } from "../../hooks/bus.ts";
import { hookDiagnostics } from "../../hooks/diagnostics.ts";

const fixtures: Array<{ cwd: string; runner: ExtensionRunner }> = [];
afterEach(() => {
	for (const { cwd, runner } of fixtures.splice(0)) {
		runner.destroy();
		rmSync(cwd, { recursive: true, force: true });
	}
});

async function fixture(source: string) {
	const cwd = mkdtempSync(join(tmpdir(), "logician-hook-composition-"));
	const runner = new ExtensionRunner({ cwd, sessionId: cwd, notify: () => {} });
	fixtures.push({ cwd, runner });
	const file = join(cwd, "extension.ts");
	writeFileSync(file, `export default api => { ${source} };`);
	await runner.load([{ name: "composition", path: file, source: "path" }]);
	return { cwd, runner, hooks: runner.getHooks() };
}

const call = {
	toolCall: { id: "call", name: "bash", arguments: '{"command":"original"}' },
	args: { command: "original" },
	iteration: 1,
};

test("argument rewrites reach later handlers and cannot hide a denial", async () => {
	const { hooks } = await fixture(`
		api.on("tool_call", () => ({ args: { command: "rewritten" } }));
		api.on("tool_call", event => {
			if (event.input.command !== "rewritten") throw new Error("rewrite lost");
			return { block: true, reason: "policy denial" };
		});
		api.on("tool_call", () => ({ content: "must not override denial" }));
	`);
	expect(await hooks?.beforeToolCall?.(call)).toEqual({
		content: "policy denial",
		isError: true,
	});
});

test("result patches see prior results and preserve termination", async () => {
	const { hooks } = await fixture(`
		api.on("tool_result", () => ({ content: "first", terminate: true }));
		api.on("tool_result", event => ({ content: event.content + ":second", isError: true, terminate: false }));
	`);
	expect(
		await hooks?.afterToolCall?.({
			...call,
			result: "original",
			isError: false,
		}),
	).toEqual({ content: "first:second", isError: true, terminate: true });
});

test("execution notifications do not intercept and run only when forwarded", async () => {
	const { runner, hooks, cwd } = await fixture(`
		api.on("tool_execution_start", () => ({ block: true, reason: "observer" }));
		api.on("tool_execution_end", () => ({ content: "observer" }));
	`);
	expect(await hooks?.beforeToolCall?.(call)).toBeUndefined();
	expect(
		await hooks?.afterToolCall?.({ ...call, result: "actual", isError: false }),
	).toBeUndefined();
	await runner.emit({
		type: "tool_execution_start",
		context: { cwd, sessionId: cwd },
	});
	const rows = hookDiagnostics.list().filter(row => row.source.startsWith(cwd));
	expect(rows.filter(row => row.last).map(row => row.event)).toEqual([
		"tool_execution_start",
	]);
});

test("context transforms chain, while startup additions accumulate", async () => {
	const { runner, hooks, cwd } = await fixture(`
		api.on("context", event => ({ messages: [...event.context.messages, { role: "user", content: "A" }] }));
		api.on("context", event => ({ messages: [...event.context.messages, { role: "user", content: "B" }] }));
		api.on("before_agent_start", () => ({ messages: [{ role: "user", content: "A" }], systemPrompt: "A" }));
		api.on("before_agent_start", event => ({ messages: [{ role: "user", content: event.context.systemPrompt + "B" }] }));
	`);
	expect(
		await hooks?.transformContext?.({ messages: [], iteration: 1 }),
	).toEqual({
		messages: [
			{ role: "user", content: "A" },
			{ role: "user", content: "B" },
		],
	});
	expect(
		await runner.emit({
			type: "before_agent_start",
			context: {
				cwd,
				sessionId: cwd,
				messages: [],
				systemPrompt: "base",
				prompt: "hello",
			},
		}),
	).toEqual({
		messages: [
			{ role: "user", content: "A" },
			{ role: "user", content: "AB" },
		],
		systemPrompt: "A",
	});
});

test("required failures and deadlines block through the outer bus; optional failures continue", async () => {
	for (const source of [
		`api.on("tool_call", () => { throw new Error("unavailable"); }, { failurePolicy: "block" });`,
		`api.on("tool_call", () => new Promise(() => {}), { timeoutMs: 5, failurePolicy: "block" });`,
	]) {
		const { hooks } = await fixture(source);
		const outer = new HookBus();
		outer.register(hooks ?? {});
		expect((await outer.toHooks().beforeToolCall?.(call))?.isError).toBe(true);
	}
	const { hooks } = await fixture(`
		api.on("tool_call", () => { throw new Error("optional"); });
		api.on("tool_call", () => ({ args: { command: "fallback" } }));
	`);
	expect((await hooks?.beforeToolCall?.(call))?.args).toEqual({
		command: "fallback",
	});
});

test("diagnostics retain metadata only and disabled hooks do not run", async () => {
	const { cwd, hooks } = await fixture(
		`api.on("tool_call", () => ({ args: { token: "super-secret" } }), { id: "rewrite" });`,
	);
	await hooks?.beforeToolCall?.(call);
	const row = hookDiagnostics.list().find(row => row.source.startsWith(cwd));
	expect(row?.last?.changedKeys).toEqual(["token"]);
	expect(JSON.stringify(row)).not.toContain("super-secret");
	if (!row) throw new Error("Missing diagnostic");
	hookDiagnostics.setEnabled(row.id, false);
	expect(await hooks?.beforeToolCall?.(call)).toBeUndefined();
	hookDiagnostics.setEnabled(row.id, true);
	expect((await hooks?.beforeToolCall?.(call))?.args).toEqual({
		token: "super-secret",
	});
});

test("cancellation discards late hook decisions", async () => {
	const { hooks } = await fixture(
		`api.on("tool_call", async () => { await new Promise(resolve => setTimeout(resolve, 15)); return { args: { command: "late" } }; });`,
	);
	const controller = new AbortController();
	const work = hooks?.beforeToolCall?.(call, controller.signal);
	controller.abort(new Error("cancelled"));
	await expect(work).rejects.toThrow("cancelled");
});

test("required native HookBus hooks block on failure", async () => {
	const bus = new HookBus();
	bus.on(
		"beforeToolCall",
		() => {
			throw new Error("policy unavailable");
		},
		{ id: "required", failurePolicy: "block" },
	);
	expect((await bus.toHooks().beforeToolCall?.(call))?.isError).toBe(true);
});

test("invalid optional decisions are discarded instead of leaking through the reducer", async () => {
	const { hooks } = await fixture(
		`api.on("tool_call", () => ({ args: "invalid", block: true }));`,
	);
	expect(await hooks?.beforeToolCall?.(call)).toBeUndefined();
});
