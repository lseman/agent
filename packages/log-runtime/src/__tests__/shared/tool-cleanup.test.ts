import { expect, test } from "bun:test";
import { ToolRegistry } from "@logician/log-core";
import { DetachedProcessScope } from "../../utilities/process-scope.ts";
import {
	getPersistentTerminalManager,
	TerminalPool,
} from "../../utilities/terminal-pool.ts";
import { withToolCleanup } from "../../utilities/tool-cleanup.ts";

test("registry cancellation waits for owned cleanup without changing extension timeout behavior", async () => {
	const registry = new ToolRegistry({ cache: null });
	const controller = new AbortController();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let cleaned = false;
	registry.register(
		withToolCleanup({
			name: "owned",
			description: "owned",
			parameters: { type: "object", properties: {} },
			execute: async (_args, ctx) => {
				entered.resolve();
				await new Promise<void>(resolve =>
					ctx.signal?.addEventListener("abort", () => resolve(), {
						once: true,
					}),
				);
				await release.promise;
				cleaned = true;
				return "settled";
			},
		}),
	);
	let returned = false;
	const pending = registry
		.execute(
			{ id: "owned", name: "owned", arguments: "{}" },
			{ signal: controller.signal },
		)
		.then(result => {
			returned = true;
			return result;
		});
	await entered.promise;
	controller.abort();
	await new Promise(resolve => setTimeout(resolve, 5));
	expect(returned).toBe(false);
	release.resolve();
	expect((await pending).isError).toBe(true);
	expect(cleaned).toBe(true);
	registry.register({
		name: "extension",
		description: "extension",
		timeoutMs: 5,
		parameters: { type: "object", properties: {} },
		execute: () => new Promise(() => {}),
	});
	expect(
		(
			await registry.execute({
				id: "extension",
				name: "extension",
				arguments: "{}",
			})
		).isError,
	).toBe(true);
});

test("persistent cancellation and pool shutdown await actual child close", async () => {
	const pool = new TerminalPool();
	const controller = new AbortController();
	const entered = Promise.withResolvers<void>();
	const pending = pool.execute("test", "printf ready; sleep 60", {
		signal: controller.signal,
		onUpdate: () => entered.resolve(),
	});
	await entered.promise;
	const terminal = pool.getTerminal("test");
	if (!terminal) throw new Error("missing terminal");
	let closed = false;
	terminal.closed.then(() => {
		closed = true;
	});
	controller.abort();
	expect((await pending).status).toBe("aborted");
	expect(closed).toBe(true);
	const next = pool.getOrCreate("next");
	await Promise.all([pool.closeAll(), pool.closeAll()]);
	expect(next.child.exitCode !== null || next.child.signalCode !== null).toBe(
		true,
	);
});

test("runtime process ownership waits for persistent terminal settlement", async () => {
	const scope = new DetachedProcessScope();
	const terminal = scope.run(() =>
		getPersistentTerminalManager().getOrCreate("owned"),
	);
	let closed = false;
	terminal.closed.then(() => {
		closed = true;
	});
	await scope.close();
	expect(closed).toBe(true);
	expect(() => scope.run(() => {})).toThrow("stopped accepting");
});

test("session abort stays active until registered tool cleanup settles", async () => {
	const { AgentSession } = await import("@logician/log-core/session");
	const { FakeBackend } = await import(
		"../../../../log-core/src/__tests__/fake-backend.ts"
	);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const session = new AgentSession({
		backend: new FakeBackend([
			() => ({
				content: "",
				stopReason: "stop",
				toolCalls: [{ id: "owned", name: "owned", arguments: "{}" }],
			}),
		]),
		maxIterations: 5,
		config: {
			baseUrl: "http://fake",
			model: "fake",
			executionProfile: "minimal",
			runtimeHooksEnabled: false,
			proactiveCompactionEnabled: false,
			tools: [
				withToolCleanup({
					name: "owned",
					description: "owned",
					parameters: { type: "object", properties: {} },
					execute: async (_args, ctx) => {
						entered.resolve();
						await new Promise<void>(resolve =>
							ctx.signal?.addEventListener("abort", () => resolve(), {
								once: true,
							}),
						);
						await release.promise;
						return "cleaned";
					},
				}),
			],
		},
	});
	const prompt = session.prompt("work");
	void prompt.catch(() => {});
	try {
		await entered.promise;
		let cancelled = false;
		const cancellation = session.abort().then(() => {
			cancelled = true;
		});
		await new Promise(resolve => setTimeout(resolve, 5));
		expect(cancelled).toBe(false);
		expect(session.phase).not.toBe("idle");
		release.resolve();
		await cancellation;
		await prompt.catch(() => {});
		expect(session.phase).toBe("idle");
	} finally {
		release.resolve();
		await session.abort();
		await prompt.catch(() => {});
	}
});
