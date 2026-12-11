import { expect, test } from "bun:test";
import { executeToolBatch } from "../../execution/tools/batch.ts";
import { ToolRegistry } from "../../tools/registry.ts";

test("explicit success beats error-like content and legacy errors remain failures", async () => {
	const registry = new ToolRegistry({ cache: null });
	for (const [name, result] of Object.entries({
		success: { content: "Error: fixture text", isError: false },
		legacy: "Error: invalid path",
		text: "failed error: exception traceback are search results",
	})) {
		registry.register({
			name,
			description: name,
			parameters: { type: "object", properties: {} },
			execute: async () => result,
		});
	}
	const batch = await executeToolBatch({
		registry,
		iteration: 1,
		rawStopReason: "stop",
		emit: () => {},
		toolCalls: ["success", "legacy", "text"].map(name => ({
			id: name,
			name,
			arguments: "{}",
		})),
	});
	expect(batch.failedToolCalls).toBe(1);
	expect(batch.messages[0]?.isError).toBe(false);
	expect(batch.messages[1]?.isError).toBe(true);
});

test("oversized results retain full output without mutating tool-owned results", async () => {
	const saved: string[] = [];
	const raw = {
		content: "λ".repeat(10000),
		isError: false,
		details: { source: "mcp" },
	};
	const registry = new ToolRegistry({
		cache: null,
		maxResultChars: 1000,
		retainToolOutput: async content => {
			saved.push(content);
			return {
				uri: "local://0",
				mimeType: "text/plain",
				size: Buffer.byteLength(content),
			};
		},
	});
	registry.register({
		name: "remote",
		description: "remote",
		parameters: { type: "object", properties: {} },
		execute: async () => raw,
	});
	const result = await registry.execute({
		id: "large",
		name: "remote",
		arguments: "{}",
	});
	expect(saved).toEqual([raw.content]);
	expect(result.content.length).toBeLessThan(1500);
	expect(result.content).toContain("local://0");
	expect(result.details?.resource).toEqual({
		uri: "local://0",
		mimeType: "text/plain",
		size: 20000,
	});
	expect(result.details?.source).toBe("mcp");
	expect(result.isError).toBe(false);
	expect(raw.content.length).toBe(10000);
	expect(raw.details).toEqual({ source: "mcp" });
});

test("retention failure preserves operation status and a bounded preview", async () => {
	const registry = new ToolRegistry({
		maxResultChars: 1000,
		retainToolOutput: async () => {
			throw new Error("storage full");
		},
	});
	registry.register({
		name: "large",
		description: "large",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: "x".repeat(10000), isError: true }),
	});
	const result = await registry.execute({
		id: "large",
		name: "large",
		arguments: "{}",
	});
	expect(result.isError).toBe(true);
	expect(result.content).toContain("not retained");
	expect(result.content.length).toBeLessThan(1500);
});
