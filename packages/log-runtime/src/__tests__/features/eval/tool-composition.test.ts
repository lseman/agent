import { expect, test } from "bun:test";
import { ToolRegistry } from "@logician/log-core";
import { executeToolBatch } from "../../../../../log-core/src/execution/tools/batch.ts";
import { PermissionPolicy } from "../../../../../log-core/src/tools/permissions.ts";
import { createEvalTool } from "../../../features/eval/eval-tool.ts";
import { createKernelManager } from "../../../features/eval/kernel-manager.ts";

test("JS composition uses harness hooks, permissions and sequential nested execution", async () => {
	const kernel = createKernelManager();
	const registry = new ToolRegistry({ cache: null });
	const ran: number[] = [];
	const events: string[] = [];
	registry.register(createEvalTool({ kernel }));
	registry.register({
		name: "lookup",
		description: "lookup",
		parameters: { type: "object", properties: { n: { type: "number" } } },
		executionMode: "sequential",
		execute: async args => {
			ran.push(Number(args.n));
			return JSON.stringify(args);
		},
	});
	registry.register({
		name: "forbidden",
		description: "denied",
		parameters: { type: "object", properties: {} },
		execute: async () => {
			throw new Error("must not run");
		},
	});
	try {
		const result = await executeToolBatch({
			registry,
			iteration: 1,
			rawStopReason: "stop",
			permissions: new PermissionPolicy({
				mode: "acceptAll",
				rules: { deny: ["forbidden"] },
			}),
			hooks: {
				beforeToolCall: ({ toolCall, args }) =>
					toolCall.name === "lookup"
						? { args: { n: Number(args.n) + 1 } }
						: undefined,
			},
			emit: event => {
				events.push(event.type);
			},
			toolCalls: [
				{
					id: "eval1",
					name: "eval",
					arguments: JSON.stringify({
						language: "js",
						code: `const results = await Promise.all([tools.call("lookup", {n:1}), tools.call("lookup", {n:2})]); console.log(results); console.log(await tools.call("forbidden")); console.log(await tools.call("eval", {language:"js",code:""}));`,
					}),
				},
			],
		});
		expect(ran).toEqual([2, 3]);
		expect(String(result.messages[0]?.content)).toContain('"isError": true');
		expect(String(result.messages[0]?.content)).toContain("Recursive kernel");
		expect(events.filter(x => x === "tool_execution_start").length).toBe(4);
	} finally {
		await kernel.stop();
	}
});

test("kernel bridge rejects stale callbacks and oversized arguments", async () => {
	const kernel = createKernelManager();
	let calls = 0;
	const callTool = async () => {
		calls++;
		return { content: "ok", isError: false };
	};
	try {
		const first = await kernel.eval({
			language: "js",
			code: `globalThis.retainedTools = tools; console.log(await tools.call("lookup", {}));`,
			callTool,
		});
		expect(first.status).toBe("success");
		const second = await kernel.eval({
			language: "js",
			code: `try { await retainedTools.call("lookup", {}); } catch (e) { console.log(e.message); } try { await tools.call("lookup", {value:"x".repeat(70000)}); } catch(e) {console.log(e.message);}`,
			callTool,
		});
		expect(second.output).toContain("scope is closed");
		expect(second.output).toContain("64KiB");
		expect(calls).toBe(1);
	} finally {
		await kernel.stop();
	}
});

test("parent cancellation aborts nested tools and resets the kernel", async () => {
	const kernel = createKernelManager();
	const registry = new ToolRegistry({ cache: null });
	const controller = new AbortController();
	let enter!: () => void;
	const entered = new Promise<void>(resolve => {
		enter = resolve;
	});
	let cancelled = false;
	registry.register(createEvalTool({ kernel }));
	registry.register({
		name: "slow",
		description: "wait",
		parameters: { type: "object", properties: {} },
		execute: async (_args, ctx) => {
			enter();
			await new Promise<void>(resolve =>
				ctx.signal?.addEventListener(
					"abort",
					() => {
						cancelled = true;
						resolve();
					},
					{ once: true },
				),
			);
			return "stopped";
		},
	});
	try {
		const running = executeToolBatch({
			registry,
			iteration: 1,
			rawStopReason: "stop",
			signal: controller.signal,
			emit: () => {},
			toolCalls: [
				{
					id: "parent",
					name: "eval",
					arguments: JSON.stringify({
						language: "js",
						code: `console.log(await tools.call("slow"));`,
					}),
				},
			],
		});
		await entered;
		controller.abort();
		await running;
		expect(cancelled).toBe(true);
		const clean = await kernel.eval({
			language: "js",
			code: `console.log("clean");`,
		});
		expect(clean.output).toBe("clean");
	} finally {
		await kernel.stop();
	}
});

test("composition bounds calls and results without poisoning the kernel", async () => {
	const kernel = createKernelManager();
	let calls = 0;
	try {
		const limited = await kernel.eval({
			language: "js",
			callTool: async () => {
				calls++;
				return { content: "ok", isError: false };
			},
			code: `for(let i=0;i<101;i++){try {await tools.call("lookup");}catch(e){console.log(e.message);}}`,
		});
		expect(limited.status).toBe("success");
		expect(limited.output).toContain("budget exceeded");
		expect(calls).toBe(100);
		const large = await kernel.eval({
			language: "js",
			callTool: async () => ({ content: "x".repeat(150000), isError: false }),
			code: `console.log(await tools.call("lookup"));`,
		});
		expect(large.output).toContain("exceeded 128KiB");
		expect(large.output).toContain('"isError": true');
	} finally {
		await kernel.stop();
	}
});
