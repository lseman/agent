import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent } from "../../application/index.ts";
import { ExtensionRegistry } from "../../features/extensions/extensions.ts";

async function fixture(body: string) {
	const cwd = await mkdtemp(join(tmpdir(), "logician-native-lifecycle-"));
	const key = `lifecycle-${cwd}`;
	const calls: string[] = [];
	const start = Promise.withResolvers<void>();
	const shutdown = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	Reflect.set(globalThis, key, { calls, start, shutdown, release });
	const file = join(cwd, "lifecycle.ts");
	await writeFile(
		file,
		`export default api => { const gate = globalThis[${JSON.stringify(key)}]; ${body} }`,
	);
	return {
		cwd,
		calls,
		start,
		shutdown,
		release,
		file,
		async clean() {
			Reflect.deleteProperty(globalThis, key);
			await rm(cwd, { recursive: true, force: true });
		},
	};
}

const lifecycleBody = `
  gate.calls.push('factory');
  api.on('session_start', () => { gate.calls.push('start'); });
  api.on('session_shutdown', async () => {
    gate.calls.push('shutdown'); gate.shutdown.resolve();
    await gate.release.promise; gate.calls.push('drained');
  });
  api.unload = () => gate.calls.push('unload');
`;

test("public harness awaits native startup and shutdown before unloading exactly once", async () => {
	const state = await fixture(lifecycleBody);
	const agent = createAgent({
		cwd: state.cwd,
		baseUrl: "http://127.0.0.1:1",
		model: "unused",
		runtimeHooksEnabled: false,
		repositoryMap: { enabled: false },
		ttsr: { builtinRules: false, judge: false },
		extensions: { dirs: { paths: [state.file] } },
	});
	try {
		await Promise.all([agent.init(), agent.init()]);
		expect(state.calls).toEqual(["factory", "start"]);
		const stopping = agent.stop();
		expect(agent.stop()).toBe(stopping);
		await state.shutdown.promise;
		expect(state.calls).toEqual(["factory", "start", "shutdown"]);
		state.release.resolve();
		await stopping;
		expect(state.calls).toEqual([
			"factory",
			"start",
			"shutdown",
			"drained",
			"unload",
		]);
	} finally {
		state.release.resolve();
		await agent.stop();
		await state.clean();
	}
});

test("reload retires the old activation before starting the next", async () => {
	const state = await fixture(lifecycleBody);
	state.release.resolve();
	const registry = new ExtensionRegistry({
		sessionId: "fixture",
		cwd: state.cwd,
		projectTrusted: false,
		extensionDirs: { paths: [state.file] },
	});
	try {
		await registry.initialize();
		await registry.reload();
		await registry.shutdown();
		expect(state.calls).toEqual([
			"factory",
			"start",
			"shutdown",
			"drained",
			"unload",
			"factory",
			"start",
			"shutdown",
			"drained",
			"unload",
		]);
	} finally {
		await registry.shutdown();
		await state.clean();
	}
});

test("shutdown cancels an uncooperative startup hook and still unloads", async () => {
	const state = await fixture(`
    api.on('session_start', async (_event, ctx) => {
      gate.calls.push('start');
      ctx.signal.addEventListener('abort', () => gate.calls.push('cancelled'), { once: true });
      gate.start.resolve(); await new Promise(() => {});
    });
    api.on('session_shutdown', () => gate.calls.push('shutdown'));
    api.unload = () => gate.calls.push('unload');
  `);
	const registry = new ExtensionRegistry({
		sessionId: "fixture",
		cwd: state.cwd,
		projectTrusted: false,
		extensionDirs: { paths: [state.file] },
	});
	try {
		const starting = registry.initialize().catch(error => error);
		await state.start.promise;
		await registry.shutdown();
		await starting;
		expect(state.calls).toEqual(["start", "cancelled", "shutdown", "unload"]);
	} finally {
		await registry.shutdown();
		await state.clean();
	}
});

test("a required shutdown failure cannot skip later cleanup handlers or unload", async () => {
	const state = await fixture(`
    api.on('session_shutdown', () => { gate.calls.push('failed'); throw new Error('close failed'); }, { failurePolicy: 'block' });
    api.on('session_shutdown', async () => { await Promise.resolve(); gate.calls.push('later'); });
    api.unload = () => gate.calls.push('unload');
  `);
	const registry = new ExtensionRegistry({
		sessionId: "fixture",
		cwd: state.cwd,
		projectTrusted: false,
		extensionDirs: { paths: [state.file] },
		notify: () => {},
	});
	try {
		await registry.initialize();
		await expect(registry.shutdown()).rejects.toThrow("Required hook");
		expect(state.calls).toEqual(["failed", "later", "unload"]);
	} finally {
		await registry.shutdown().catch(() => {});
		await state.clean();
	}
});
