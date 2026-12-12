import { expect, test } from "bun:test";
import path from "node:path";
import { staticWorkspaceImports } from "../support/module-graph.ts";

test("default tool construction does not import the agent engine or delegation", () => {
	const packagesRoot = path.resolve(import.meta.dir, "../../../..");
	const entry = path.resolve(import.meta.dir, "../../tools/default-tools.ts");
	const files = staticWorkspaceImports(entry, packagesRoot);
	expect(files).toContain(entry);
	const unwanted = files.filter(
		file =>
			file.endsWith("/logician/src/engine/index.ts") ||
			file.includes("/logician/src/engine/execution/") ||
			file.includes("/logician/src/engine/providers/") ||
			file.includes("/logician/src/engine/persistence/") ||
			file.includes("/logician/src/features/delegation/") ||
			file.includes("/logician/src/engine/context/compaction/"),
	);
	expect(unwanted).toEqual([]);
});

test("transport cancellation and truncation imports stay independent of the core barrel", () => {
	const packagesRoot = path.resolve(import.meta.dir, "../../../..");
	for (const relative of [
		"features/mcp/http-client.ts",
		"features/mcp/stdio-client.ts",
		"utilities/truncate.ts",
	]) {
		const files = staticWorkspaceImports(
			path.resolve(import.meta.dir, "../..", relative),
			packagesRoot,
		);
		expect(
			files.some(file => file.endsWith("/logician/src/engine/index.ts")),
		).toBe(false);
	}
});

test("importing and constructing unused default tools creates no process storage", async () => {
	const { mkdtempSync, readdirSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const directory = mkdtempSync(path.join(tmpdir(), "logician-idle-import-"));
	const defaultTools = path.resolve(
		import.meta.dir,
		"../../tools/default-tools.ts",
	);
	const toolRouter = path.resolve(
		import.meta.dir,
		"../../application/support/tool-router.ts",
	);
	const source = `
const { createDefaultTools } = await import(${JSON.stringify(defaultTools)});
createDefaultTools();
const { ToolRouter } = await import(${JSON.stringify(toolRouter)});
const router = new ToolRouter({ cwd: process.cwd(), sessionId: "idle", projectTrusted: false, autoStartMcp: false, emit: () => {}, onToolAdded: () => {}, onContextChanged: () => {} });
router.getDefaultTools();
await router.close();
`;
	try {
		const child = Bun.spawn([process.execPath, "--eval", source], {
			cwd: directory,
			env: { ...process.env, TMPDIR: directory },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exitCode, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect({ exitCode, stdout, stderr }).toEqual({
			exitCode: 0,
			stdout: "",
			stderr: "",
		});
		expect(readdirSync(directory)).toEqual([]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
