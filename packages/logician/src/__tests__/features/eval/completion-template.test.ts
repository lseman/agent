import { expect, test } from "bun:test";
import { createCompletionTool } from "../../../features/eval/completion-tool.ts";
import { createKernelManager } from "../../../features/eval/kernel-manager.ts";

test("completion kernel preserves literal dollar sequences and nested placeholder text", async () => {
	const requests: Record<string, unknown>[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async request => {
			if (new URL(request.url).pathname !== "/v1/chat/completions")
				return new Response("wrong endpoint", { status: 404 });
			requests.push((await request.json()) as Record<string, unknown>);
			return Response.json({
				model: "fixture",
				choices: [{ message: { content: "done" }, finish_reason: "stop" }],
			});
		},
	});
	const kernel = createKernelManager();
	const prompt = "$& $$ $` $' %OPTIONS% %HANDLE_ID%";
	const model = "fixture%PROMPT%$&";
	try {
		const tool = createCompletionTool({
			kernel,
			config: {
				baseUrl: `http://127.0.0.1:${server.port}/v1`,
				chatTemplate: "%OPTIONS%$&",
			},
		});
		const result = await tool.execute(
			{
				prompt,
				model,
				schema: { type: "string", description: "%HANDLE_ID%$&" },
			},
			{},
		);
		expect(result).toContain("Completion started");
		expect(requests).toHaveLength(1);
		expect(requests[0]?.messages).toEqual([{ role: "user", content: prompt }]);
		expect(requests[0]?.model).toBe(model);
	} finally {
		await kernel.stop();
		server.stop(true);
	}
});

test("completion cancellation stops an active HTTP request and permits a fresh kernel", async () => {
	const entered = Promise.withResolvers<void>();
	const disconnected = Promise.withResolvers<void>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode('{"choices":['));
						entered.resolve();
					},
					cancel() {
						disconnected.resolve();
					},
				}),
				{ headers: { "Content-Type": "application/json" } },
			),
	});
	const kernel = createKernelManager();
	const controller = new AbortController();
	const tool = createCompletionTool({
		kernel,
		config: { baseUrl: `http://127.0.0.1:${server.port}` },
	});
	const running = tool.execute(
		{ prompt: "wait for response" },
		{ signal: controller.signal },
	);
	try {
		await entered.promise;
		controller.abort();
		const result = await Promise.race([
			running,
			Bun.sleep(200).then(() => null),
		]);
		expect(result).not.toBeNull();
		expect(String(result)).toContain("abort");
		expect(
			await Promise.race([
				disconnected.promise.then(() => true),
				Bun.sleep(1000).then(() => false),
			]),
		).toBe(true);
		const fresh = await kernel.eval({
			language: "js",
			code: "console.log('fresh')",
		});
		expect(fresh.status).toBe("success");
		expect(fresh.output).toBe("fresh");
	} finally {
		await kernel.stop();
		await running.catch(() => {});
		server.stop(true);
	}
});

test("invalid completion arguments never enter the kernel or disturb its state", async () => {
	const kernel = createKernelManager();
	await kernel.eval({
		language: "js",
		code: "globalThis.retainedCompletionState = 42",
	});
	const evaluate = kernel.eval;
	let calls = 0;
	kernel.eval = async () => {
		calls++;
		return { status: "success", output: "" };
	};
	try {
		const tool = createCompletionTool({ kernel });
		for (const args of [
			{},
			{ prompt: 42 },
			{ prompt: " " },
			{ prompt: "ok", model: false },
			{ prompt: "ok", temperature: "1" },
			{ prompt: "ok", temperature: NaN },
			{ prompt: "ok", temperature: -1 },
			{ prompt: "ok", temperature: 3 },
			{ prompt: "ok", max_tokens: 0 },
			{ prompt: "ok", max_tokens: 1.5 },
			{ prompt: "ok", max_tokens: Infinity },
			{ prompt: "ok", schema: [] },
			{ prompt: "ok", schema: null },
			{ prompt: "ok", unexpected: true },
		]) {
			expect(String(await tool.execute(args, {}))).toStartWith("Error:");
		}
		expect(calls).toBe(0);
		kernel.eval = evaluate;
		const retained = await kernel.eval({
			language: "js",
			code: "console.log(retainedCompletionState)",
		});
		expect(retained.output).toBe("42");
	} finally {
		kernel.eval = evaluate;
		await kernel.stop();
	}
});

test("completion handles return their stored text through the wait tool", async () => {
	const { createWaitTool } = await import(
		"../../../features/eval/wait-tool.ts"
	);
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () =>
			Response.json({
				model: "fixture",
				choices: [
					{ message: { content: "stored answer" }, finish_reason: "stop" },
				],
			}),
	});
	const kernel = createKernelManager();
	try {
		const completion = createCompletionTool({
			kernel,
			config: { baseUrl: `http://127.0.0.1:${server.port}` },
		});
		const started = String(await completion.execute({ prompt: "answer" }, {}));
		const handle = /Handle: (\S+)/.exec(started)?.[1];
		expect(handle).toBeDefined();
		const wait = createWaitTool({ kernel });
		const output = String(
			await wait.execute({ handles: [handle], timeout_ms: 0 }, {}),
		);
		expect(JSON.parse(output)).toEqual([
			{
				handle,
				status: "completed",
				text: "stored answer",
				model: "fixture",
				finishReason: "stop",
			},
		]);
		const timed = JSON.parse(
			String(await wait.execute({ handles: ["missing"], timeout_ms: 25 }, {})),
		);
		expect(timed).toEqual([{ handle: "missing", status: "timeout", text: "" }]);
		const retained = JSON.parse(
			String(await wait.execute({ handles: [handle], timeout_ms: 0 }, {})),
		);
		expect(retained[0]?.text).toBe("stored answer");
		const literal = "$&%TIMEOUT_MS%";
		expect(
			JSON.parse(
				String(await wait.execute({ handles: [literal], timeout_ms: 0 }, {})),
			),
		).toEqual([{ handle: literal, status: "timeout", text: "" }]);
	} finally {
		await kernel.stop();
		server.stop(true);
	}
});

test("invalid wait arguments cannot enter kernel admission", async () => {
	const { createWaitTool } = await import(
		"../../../features/eval/wait-tool.ts"
	);
	const kernel = createKernelManager();
	const evaluate = kernel.eval;
	let calls = 0;
	kernel.eval = async () => {
		calls++;
		return { status: "success", output: "[]" };
	};
	try {
		const wait = createWaitTool({ kernel });
		for (const args of [
			{},
			{ handles: "one" },
			{ handles: [] },
			{ handles: [42] },
			{ handles: [" "] },
			{ handles: ["one"], timeout_ms: "10" },
			{ handles: ["one"], timeout_ms: -1 },
			{ handles: ["one"], timeout_ms: Infinity },
			{ handles: ["one"], timeout_ms: 0.5 },
			{ handles: ["one"], timeout_ms: 2147483647 },
			{ handles: ["one"], unknown: true },
			{ handles: ["one"], consume: "true" },
		]) {
			expect(String(await wait.execute(args, {}))).toStartWith("Error:");
		}
		expect(calls).toBe(0);
	} finally {
		kernel.eval = evaluate;
		await kernel.stop();
	}
});

test("short waits never schedule a poll beyond their remaining budget", async () => {
	const { createWaitTool } = await import(
		"../../../features/eval/wait-tool.ts"
	);
	const kernel = createKernelManager();
	try {
		const setup = await kernel.eval({
			language: "js",
			code: `
globalThis.waitPollDelays = [];
globalThis.originalWaitTimer = setTimeout;
globalThis.setTimeout = (callback, delay, ...args) => {
    waitPollDelays.push(delay);
    return originalWaitTimer(callback, delay, ...args);
};`,
		});
		expect(setup.status).toBe("success");
		const wait = createWaitTool({ kernel });
		const result = JSON.parse(
			String(await wait.execute({ handles: ["missing"], timeout_ms: 25 }, {})),
		);
		expect(result[0]?.status).toBe("timeout");
		const observed = await kernel.eval({
			language: "js",
			code: "console.log(JSON.stringify(waitPollDelays))",
		});
		const delays = JSON.parse(observed.output) as number[];
		expect(delays.length).toBeGreaterThan(0);
		expect(delays.every(delay => delay > 0 && delay <= 25)).toBe(true);
	} finally {
		await kernel.stop();
	}
});

test("completion JSON hints report parse outcomes without promoting them to schema validation", async () => {
	const { createWaitTool } = await import(
		"../../../features/eval/wait-tool.ts"
	);
	const outputs = ["42", "not JSON"];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () =>
			Response.json({
				choices: [
					{ message: { content: outputs.shift() }, finish_reason: "stop" },
				],
			}),
	});
	const kernel = createKernelManager();
	try {
		const completion = createCompletionTool({
			kernel,
			config: { baseUrl: `http://127.0.0.1:${server.port}` },
		});
		const wait = createWaitTool({ kernel });
		for (const [text, status] of [
			["42", "parsed"],
			["not JSON", "parse_failed"],
		]) {
			const started = String(
				await completion.execute(
					{ prompt: "answer", schema: { type: "object" } },
					{},
				),
			);
			const handle = /Handle: (\S+)/.exec(started)?.[1];
			expect(handle).toBeDefined();
			const result = JSON.parse(
				String(await wait.execute({ handles: [handle], timeout_ms: 0 }, {})),
			);
			expect(result[0]?.text).toBe(text);
			expect(result[0]?.validation).toBe(status);
		}
	} finally {
		await kernel.stop();
		server.stop(true);
	}
});

test("consuming wait results releases only requested handles after collecting duplicates", async () => {
	const { createWaitTool } = await import(
		"../../../features/eval/wait-tool.ts"
	);
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () =>
			Response.json({
				choices: [
					{ message: { content: "retained text" }, finish_reason: "stop" },
				],
			}),
	});
	const kernel = createKernelManager();
	try {
		const completion = createCompletionTool({
			kernel,
			config: { baseUrl: `http://127.0.0.1:${server.port}` },
		});
		const first = /Handle: (\S+)/.exec(
			String(await completion.execute({ prompt: "first" }, {})),
		)?.[1];
		const second = /Handle: (\S+)/.exec(
			String(await completion.execute({ prompt: "second" }, {})),
		)?.[1];
		expect(first).toBeDefined();
		expect(second).toBeDefined();
		const wait = createWaitTool({ kernel });
		const consumed = JSON.parse(
			String(
				await wait.execute(
					{ handles: [first, first], timeout_ms: 0, consume: true },
					{},
				),
			),
		);
		expect(consumed.map((result: { status: string }) => result.status)).toEqual(
			["completed", "completed"],
		);
		const after = JSON.parse(
			String(
				await wait.execute({ handles: [first, second], timeout_ms: 0 }, {}),
			),
		);
		expect(after.map((result: { status: string }) => result.status)).toEqual([
			"timeout",
			"completed",
		]);
		const retained = JSON.parse(
			String(await wait.execute({ handles: [second], timeout_ms: 0 }, {})),
		);
		expect(retained[0]?.text).toBe("retained text");
	} finally {
		await kernel.stop();
		server.stop(true);
	}
});

test("coding model selection does not activate separate model experiments", async () => {
	const { AgentRuntime } = await import(
		"../../../application/agent-runtime.ts"
	);
	const received: string[] = [];
	const server = (name: string) =>
		Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async request => {
				const payload = (await request.json()) as { model: string };
				received.push(`${name}:${payload.model}`);
				return Response.json({
					choices: [{ message: { content: "done" }, finish_reason: "stop" }],
				});
			},
		});
	const first = server("first");
	const second = server("second");
	const runtime = new AgentRuntime({
		baseUrl: `http://127.0.0.1:${first.port}`,
		model: "first-model",
		models: [
			{
				name: "Second",
				model: "second-model",
				url: `http://127.0.0.1:${second.port}/v1/`,
			},
		],
		runtimeHooksEnabled: false,
		graphicianEnabled: false,
		fffgrepEnabled: false,
	});
	try {
		expect(runtime.getTools().has("completion")).toBe(false);
		expect(runtime.getTools().has("wait")).toBe(false);
		runtime.models.selectOption("0:Second");
		expect(runtime.getTools().has("completion")).toBe(false);
		expect(received).toEqual([]);
	} finally {
		await runtime.stop();
		first.stop(true);
		second.stop(true);
	}
});
