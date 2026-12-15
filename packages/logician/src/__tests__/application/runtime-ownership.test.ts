import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../application/agent-runtime.ts";
import type { RuntimeLifecycleDependencies } from "../../application/lifecycle/runtime-lifecycle.ts";
import { RuntimeLifecycle } from "../../application/lifecycle/runtime-lifecycle.ts";
import { ToolRouter } from "../../application/support/tool-router.ts";
import { ExtensionRegistry } from "../../features/extensions/extensions.ts";
import type { McpClient } from "../../features/mcp/client.ts";
import {
	getMcpRegistryInstance,
	McpServerRegistry,
} from "../../features/mcp/mcp-server-registry.ts";
import { read } from "../../tools/read-file.ts";

function client(name: string): McpClient {
	return {
		name: `github-${name}`,
		initialize: async () => {},
		listTools: async () => [],
		listResources: async () => ({ resources: [] }),
		readResource: async () => ({ contents: [{ text: name }] }),
		callTool: async () => ({ owner: name }),
		close: () => {},
	};
}

test("runtime resource tools keep their own MCP and GitHub clients after another runtime starts or stops", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "logician-mcp-ownership-"));
	const globalRegistry = getMcpRegistryInstance();
	const make = (sessionId: string) =>
		new ToolRouter({
			cwd,
			sessionId,
			projectTrusted: false,
			tools: [read],
			emit: () => {},
			onToolAdded: () => {},
			onContextChanged: () => {},
		});
	const first = make("first");
	const firstRegistry: McpServerRegistry = Reflect.get(first, "mcpRegistry");
	firstRegistry.clients = [client("first")];
	const second = make("second");
	const secondRegistry: McpServerRegistry = Reflect.get(second, "mcpRegistry");
	secondRegistry.clients = [client("second")];
	const resolve = async (router: ToolRouter, path: string) => {
		const tool = router.getDefaultTools().find(tool => tool.name === "read");
		if (!tool) throw new Error("missing read tool");
		const result = await tool.execute({ path }, { cwd });
		return typeof result === "string" ? result : result.content;
	};
	try {
		expect(getMcpRegistryInstance()).toBe(globalRegistry);
		for (const scheme of [
			"mcp://",
			"issue://owner/repo/1",
			"pr://owner/repo/1",
		]) {
			expect(await resolve(first, scheme)).toContain("first");
			expect(await resolve(second, scheme)).toContain("second");
		}
		await second.close();
		expect(await resolve(first, "mcp://github-first/resource")).toContain(
			"first",
		);
		expect(await resolve(first, "issue://owner/repo/1")).toContain("first");
	} finally {
		await Promise.all([first.close(), second.close()]);
		await rm(cwd, { recursive: true, force: true });
	}
});

test("constructing and inspecting a runtime does not load extensions or connect MCP", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "logician-idle-runtime-"));
	const extensions = spyOn(ExtensionRegistry.prototype, "initialize");
	const mcp = spyOn(McpServerRegistry.prototype, "load");
	const runtime = new AgentRuntime({
		cwd,
		baseUrl: "http://127.0.0.1:1",
		model: "unused",
		tools: [read],
		runtimeHooksEnabled: false,
		repositoryMap: { enabled: false },
		ttsr: { builtinRules: false, judge: false },
	});
	try {
		await runtime.getState();
		await runtime.getState();
		expect(extensions).not.toHaveBeenCalled();
		expect(mcp).not.toHaveBeenCalled();
		await runtime.stop();
		await runtime.init();
		expect(extensions).not.toHaveBeenCalled();
		expect(mcp).not.toHaveBeenCalled();
	} finally {
		await runtime.stop();
		extensions.mockRestore();
		mcp.mockRestore();
		await rm(cwd, { recursive: true, force: true });
	}
});

test("concurrent lifecycle initialization joins startup without waiting for MCP", async () => {
	const ready = Promise.withResolvers<void>();
	const never = new Promise<void>(() => {});
	let sessions = 0;
	let discoveries = 0;
	const dependencies = {
		cancel: async () => {},
		resetTurns: () => {},
		dropSession: () => {},
		clearSession: () => {},
		resetIdentity: () => {},
		endPluginSession: async () => {},
		resetPlugin: () => {},
		refreshPluginContext: () => {},
		resetInjectedContext: () => {},
		resetDiscoveredResources: () => {},
		injectSkills: async () => {},
		injectPrompts: async () => {},
		reloadExtensions: async () => {},
		reportExtensionError: () => {},
		closeResources: [],
		resetActivity: () => {},
		publishUsage: () => {},
		emitTurnEnd: () => {},
		extensionsReady: () => ready.promise,
		ensurePluginsStarted: async () => {},
		ensureSession: () => {
			sessions++;
		},
		loadMcp: () => {
			discoveries++;
			return never;
		},
		reportMcpError: () => {},
	} satisfies RuntimeLifecycleDependencies;
	const lifecycle = new RuntimeLifecycle(dependencies);
	const first = lifecycle.initialize();
	const second = lifecycle.initialize();
	expect(first).toBe(second);
	ready.resolve();
	expect(await first).toBe(true);
	expect(await lifecycle.initialize()).toBe(true);
	expect(sessions).toBe(1);
	expect(discoveries).toBe(1);
});

test("extension initialization is shared and shutdown prevents late registrations", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "logician-extension-close-"));
	const key = `extension-gate-${cwd}`;
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let unloaded = 0;
	Reflect.set(globalThis, key, {
		entered,
		release,
		unload: () => {
			unloaded++;
		},
	});
	const file = join(cwd, "delayed.ts");
	await writeFile(
		file,
		`export default async api => {
  const gate = globalThis[${JSON.stringify(key)}];
  api.unload = gate.unload;
  gate.entered.resolve();
  await gate.release.promise;
  api.registerCommand({ name: "late", description: "late", handler: () => "late" });
 };`,
	);
	const extensions = new ExtensionRegistry({
		cwd,
		sessionId: "delayed",
		projectTrusted: false,
		extensionDirs: { user: join(cwd, "no-user-extensions"), paths: [file] },
	});
	try {
		const first = extensions.initialize();
		expect(extensions.initialize()).toBe(first);
		let settled = false;
		void first.then(() => {
			settled = true;
		});
		await entered.promise;
		expect(settled).toBe(false);
		extensions.close();
		release.resolve();
		await first;
		await extensions.initialize();
		await extensions.reload();
		expect(extensions.runner).toBeNull();
		expect(extensions.getCommands()).toEqual([]);
		expect(unloaded).toBe(1);
	} finally {
		release.resolve();
		extensions.close();
		Reflect.deleteProperty(globalThis, key);
		await rm(cwd, { recursive: true, force: true });
	}
});
