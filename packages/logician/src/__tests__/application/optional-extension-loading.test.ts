import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type ExtensionRuntimeDeps,
	resolveRuntimeTools,
} from "../../engine/agent/integrations/extensions.ts";
import type { AgentConfig } from "../../engine/index.ts";
import { ExtensionRegistry } from "../../features/extensions/extensions.ts";

test("optional workflows load from a trusted project's extension directory", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-optional-loading-"));
	const directory = join(cwd, ".logician", "extensions");
	mkdirSync(directory, { recursive: true });
	const entry = (feature: string) =>
		JSON.stringify(
			fileURLToPath(
				new URL(`../../features/${feature}/extension.ts`, import.meta.url),
			),
		);
	writeFileSync(
		join(directory, "retrieval.ts"),
		`export { default } from ${entry("rag")};`,
	);
	writeFileSync(
		join(directory, "memory.ts"),
		`export { default } from ${entry("memoriam")};`,
	);
	writeFileSync(
		join(directory, "eoh.ts"),
		`import { createHeuristicEvolutionExtension } from ${entry("eoh")}; export default createHeuristicEvolutionExtension({ baseUrl: "http://127.0.0.1:1", model: "unused" });`,
	);
	writeFileSync(
		join(directory, "autoresearch.ts"),
		`import { createAutoresearchExtension } from ${entry("autoresearch")}; export default createAutoresearchExtension({ cwd: ${JSON.stringify(cwd)} });`,
	);
	writeFileSync(
		join(directory, "completion.ts"),
		`import { createCompletionExtension } from ${entry("eval")}; export default createCompletionExtension({ cwd: ${JSON.stringify(cwd)}, baseUrl: "http://127.0.0.1:1", model: "unused", jsPath: ${JSON.stringify(process.execPath)} });`,
	);
	writeFileSync(
		join(directory, "reasoning.ts"),
		`import { createReasoningExtension } from ${entry("reasoning")}; export default createReasoningExtension({ backend: { generate: async () => { throw new Error("Activation must not infer"); } } });`,
	);
	const registry = new ExtensionRegistry({
		sessionId: "optional-loading",
		cwd,
		projectTrusted: true,
	});
	const untrusted = new ExtensionRegistry({
		sessionId: "untrusted",
		cwd,
		projectTrusted: false,
	});
	try {
		await untrusted.initialize();
		await untrusted.getLoadPromise();
		expect(untrusted.getCommands()).toEqual([]);
		expect(untrusted.runner?.getTools()).toEqual([]);
		await registry.initialize();
		await registry.getLoadPromise();
		expect(
			registry
				.getCommands()
				.map(command => command.name)
				.sort(),
		).toEqual(["autoresearch", "eoh", "memory", "obs"]);
		expect(
			registry.runner
				?.getTools()
				.map(tool => tool.name)
				.sort(),
		).toEqual([
			"completion",
			"init_experiment",
			"log_experiment",
			"memory_get",
			"rag_delete",
			"rag_ingest",
			"rag_list",
			"rag_search",
			"reason",
			"recall",
			"retain",
			"run_experiment",
			"wait",
		]);
		expect(await registry.executeCommand("eoh", "status")).toBeDefined();
		const runtimeTools = resolveRuntimeTools(
			{
				getExtensionRunner: () => registry.runner,
				getCwd: () => cwd,
				getSessionId: () => "optional-loading",
			} as unknown as ExtensionRuntimeDeps,
			{ tools: [] } as unknown as AgentConfig,
		);
		for (const name of ["recall", "memory_get", "rag_search", "rag_list"]) {
			expect(runtimeTools.find(tool => tool.name === name)?.readOnly).toBe(
				true,
			);
		}
		for (const name of ["retain", "rag_ingest", "rag_delete"]) {
			expect(
				runtimeTools.find(tool => tool.name === name)?.readOnly === true,
			).toBe(false);
		}
	} finally {
		registry.runner?.destroy();
		untrusted.runner?.destroy();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("reload waits for native factories and removes disabled extensions", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-extension-reload-"));
	const directory = join(cwd, ".logician", "extensions");
	mkdirSync(directory, { recursive: true });
	const registry = new ExtensionRegistry({
		cwd,
		sessionId: "reload",
		projectTrusted: true,
	});
	try {
		await registry.initialize();
		const entry = join(directory, "late.ts");
		writeFileSync(
			entry,
			`await new Promise(resolve => setTimeout(resolve, 30)); export default api => api.registerCommand({ name: "late", description: "Late command", handler: () => "loaded" });`,
		);
		await registry.reload();
		expect(await registry.executeCommand("late", "")).toBe("loaded");
		rmSync(entry);
		await registry.reload();
		expect(registry.getCommands()).toEqual([]);
	} finally {
		registry.runner?.destroy();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("reload picks up edits to a native extension entry file", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-edited-extension-"));
	const directory = join(cwd, ".logician", "extensions");
	mkdirSync(directory, { recursive: true });
	const entry = join(directory, "configured #workflow.ts");
	const write = (value: string) =>
		writeFileSync(
			entry,
			`export default api => api.registerCommand({ name: "configured", description: "Configured workflow", handler: () => ${JSON.stringify(value)} });`,
		);
	const registry = new ExtensionRegistry({
		cwd,
		sessionId: "edited",
		projectTrusted: true,
	});
	try {
		write("original");
		await registry.initialize();
		await registry.getLoadPromise();
		expect(await registry.executeCommand("configured", "")).toBe("original");
		write("updated");
		await registry.reload();
		expect(await registry.executeCommand("configured", "")).toBe("updated");
		write("original");
		await registry.reload();
		expect(await registry.executeCommand("configured", "")).toBe("original");
	} finally {
		registry.runner?.destroy();
		rmSync(cwd, { recursive: true, force: true });
	}
});
