import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry } from "../../engine/index.ts";
import {
	type ArtifactManager,
	createSessionArtifactManager,
} from "../../resources/artifact-manager.ts";
import { retainToolOutput } from "../../resources/tool-output.ts";

let artifacts: ArtifactManager | undefined;

test("the shared output store preserves the full Unicode result behind its resource URI", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "logician-tool-output-"));
	artifacts = undefined;
	artifacts = createSessionArtifactManager({ cwd, sessionId: "output-test" });
	try {
		const content = "λ".repeat(10000);
		const registry = new ToolRegistry({
			maxResultChars: 1000,
			retainToolOutput: (content, name) =>
				retainToolOutput(artifacts, content, name),
		});
		registry.register({
			name: "remote",
			description: "remote",
			origin: { kind: "mcp", server: "test", tool: "remote" },
			parameters: { type: "object", properties: {} },
			execute: async () => ({ content, isError: false }),
		});
		const output = await registry.execute({
			id: "remote",
			name: "remote",
			arguments: "{}",
		});
		const resource = output.details?.resource;
		expect(resource).toEqual({
			uri: "local://0",
			mimeType: "text/plain",
			size: 20000,
		});
		expect(output.content).toContain("local://0");
		expect(await artifacts.read("0")).toBe(content);
	} finally {
		artifacts = undefined;
		await rm(cwd, { recursive: true, force: true });
	}
});
