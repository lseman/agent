import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRouter } from "../../application/support/tool-router.ts";
import { createEvalTool } from "../../features/eval/eval-tool.ts";
import { createKernelManager } from "../../features/eval/kernel-manager.ts";
import { createSessionArtifactManager } from "../../resources/artifact-manager.ts";
import { retainToolOutput } from "../../resources/tool-output.ts";
import { read } from "../../tools/read-file.ts";

// Real router instances exercise the same binding used by runtime construction.
test("artifact IDs, reads, and completion are isolated across runtimes and conversation switches", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "logician-session-artifacts-"));
	let active = "first";
	const make = (sessionId: string, currentSessionId?: () => string) =>
		new ToolRouter({
			cwd,
			sessionId,
			currentSessionId,
			tools: [read],
			projectTrusted: true,
			autoStartMcp: false,
			emit: () => {},
			onToolAdded: () => {},
			onContextChanged: () => {},
		});
	const first = make("first", () => active);
	const second = make("second");
	try {
		expect(await first.artifacts.save("first body", "test")).toBe("0");
		expect(await second.artifacts.save("second body", "test")).toBe("0");
		const firstRead = first
			.getDefaultTools()
			.find(tool => tool.name === "read");
		const secondRead = second
			.getDefaultTools()
			.find(tool => tool.name === "read");
		if (!firstRead || !secondRead) throw new Error("missing readers");
		const text = async (tool: typeof firstRead) => {
			const output = await tool.execute({ path: "local://0" }, { cwd });
			return typeof output === "string" ? output : output.content;
		};
		expect(await text(firstRead)).toContain("first body");
		expect(await text(secondRead)).toContain("second body");
		active = "third";
		expect(await first.completeInternalUrl("local", "0")).toEqual([]);
		expect(await first.artifacts.save("third body", "test")).toBe("0");
		expect(await text(firstRead)).toContain("third body");
		expect(await text(secondRead)).toContain("second body");
		active = "first";
		expect(await text(firstRead)).toContain("first body");
		expect(await first.artifacts.save("another", "test")).toBe("1");
	} finally {
		await first.close();
		await second.close();
		await rm(cwd, { recursive: true, force: true });
	}
});

test("eval retains output in the manager captured at operation start", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "logician-eval-artifacts-"));
	const first = createSessionArtifactManager({ cwd, sessionId: "first" });
	const second = createSessionArtifactManager({ cwd, sessionId: "second" });
	let current = first;
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const kernel = createKernelManager();
	kernel.eval = async () => {
		entered.resolve();
		await release.promise;
		return { status: "success", output: "a".repeat(20000) };
	};
	try {
		const tool = createEvalTool({ kernel, artifacts: () => current });
		const pending = tool.execute({ language: "js", code: "ignored" }, {});
		await entered.promise;
		current = second;
		release.resolve();
		await pending;
		expect(await first.listIds()).toEqual(["0"]);
		expect(await second.listIds()).toEqual([]);
		const retained = await retainToolOutput(second, "second result", "test");
		expect(retained?.uri).toBe("local://0");
	} finally {
		await kernel.stop();
		await rm(cwd, { recursive: true, force: true });
	}
});

test("artifact session IDs cannot escape their owning directory", () => {
	for (const sessionId of ["", ".", "..", "../other", "a/b", "a\\b", "a\0b"])
		expect(() =>
			createSessionArtifactManager({ cwd: process.cwd(), sessionId }),
		).toThrow("path segment");
});
