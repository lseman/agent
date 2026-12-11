import { expect, test } from "bun:test";
import type { Tool, ToolContext, ToolResult } from "@logician/log-core";
import { createRunCodeTool } from "../../tools/run-code.ts";

type CallRecord = { name: string; args: Record<string, unknown> };
type StubResult = { content: string; isError?: boolean };
type CallTool = NonNullable<ToolContext["callTool"]>;

/** Records every nested call and answers from a fixed table. */
function makeCallTool(results: Record<string, StubResult> = {}) {
	const calls: CallRecord[] = [];
	const callTool: CallTool = async (name, args) => {
		calls.push({ name, args });
		const result = results[name] ?? { content: "" };
		return { content: result.content, isError: result.isError ?? false };
	};
	return { calls, callTool };
}

function fakeTool(name: string): Tool {
	return {
		name,
		description: `fake tool ${name}`,
		parameters: { type: "object", properties: {} },
		execute: async () => "",
	} as unknown as Tool;
}

function makeCtx(callTool?: CallTool): ToolContext {
	return {
		callTool,
		signal: new AbortController().signal,
	} as unknown as ToolContext;
}

function text(result: string | ToolResult): string {
	return typeof result === "string" ? result : result.content;
}

test("script calls tools and aggregates results", async () => {
	const { calls, callTool } = makeCallTool({
		add: { content: "3" },
		echo: { content: "hi" },
	});
	const tool = createRunCodeTool({
		getTools: () => [fakeTool("add"), fakeTool("echo")],
	});
	const out = text(
		await tool.execute(
			{
				code: 'const a = await tools.add({ a: 1, b: 2 });\nconst e = await tools.echo({ msg: "hi" });\nreturn [a, e].join("|");',
			},
			makeCtx(callTool),
		),
	);
	expect(out).toContain("3|hi");
	expect(out).toContain("[run_code] 2 tool calls, 2 ok, 0 errors");
	expect(calls).toEqual([
		{ name: "add", args: { a: 1, b: 2 } },
		{ name: "echo", args: { msg: "hi" } },
	]);
}, 30_000);

test("recursion-guard tools are not callable from scripts", async () => {
	const { callTool } = makeCallTool();
	const tool = createRunCodeTool({
		getTools: () => [fakeTool("run_code"), fakeTool("eval"), fakeTool("add")],
	});
	const out = text(
		await tool.execute(
			{ code: "return ALL_TOOLS.map(t => t.name);" },
			makeCtx(callTool),
		),
	);
	expect(out).toContain("add");
	expect(out).not.toContain("run_code");
	expect(out).not.toContain("eval");
}, 30_000);

test("tool errors surface as script failures", async () => {
	const { callTool } = makeCallTool({
		fail: { content: "boom", isError: true },
	});
	const tool = createRunCodeTool({ getTools: () => [fakeTool("fail")] });
	const out = text(
		await tool.execute({ code: "await tools.fail({});" }, makeCtx(callTool)),
	);
	expect(out).toContain("run_code failed");
	expect(out).toContain("boom");
	expect(out).toContain("1 error");
}, 30_000);

test("empty code is rejected", async () => {
	const tool = createRunCodeTool({ getTools: () => [] });
	const out = text(await tool.execute({ code: "   " }, makeCtx()));
	expect(out).toBe("Error: run_code requires non-empty 'code'.");
});

test("missing callTool is rejected", async () => {
	const tool = createRunCodeTool({ getTools: () => [fakeTool("add")] });
	const out = text(await tool.execute({ code: "return 1;" }, makeCtx()));
	expect(out).toBe(
		"Error: nested tool execution is unavailable in this context.",
	);
});

test("store values persist across runs of the tool", async () => {
	const { callTool } = makeCallTool();
	const tool = createRunCodeTool({ getTools: () => [fakeTool("add")] });
	const ctx = makeCtx(callTool);
	await tool.execute(
		{ code: 'store("greeting", "hello"); return "stored";' },
		ctx,
	);
	const out = text(
		await tool.execute({ code: 'return load("greeting");' }, ctx),
	);
	expect(out).toContain("hello");
}, 30_000);
