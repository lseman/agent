import { expect, test } from "bun:test";
import {
	type Archive,
	SNAPCOMPACT_PRESERVE_KEY,
} from "../../../context/compaction/bitmap/index.ts";
import {
	compactToFit,
	estimateCompactionTokens,
} from "../../../context/compaction/engine/index.ts";
import { runCompaction } from "../../../context/compaction/orchestration/session-compaction.ts";
import type {
	CompactableMessage,
	Message,
} from "../../../contracts/messages.ts";
import type { LLMBackend } from "../../../providers/backend.ts";

function history(): Message[] {
	return Array.from({ length: 24 }, (_, index) => ({
		role: index % 2 ? "assistant" : "user",
		content: `turn-${index} ${"retained context ".repeat(400)}`,
	}));
}

test("Snapcompact honors render=false and accounts for replayed archive text", async () => {
	const result = await compactToFit(history(), {
		triggerTokens: 0,
		settings: {
			mode: "snapcompact",
			keepRecentTokens: 200,
			frameOptions: { render: false },
		},
	});
	expect(result.changed).toBe(true);
	const archive = result.messages[0]?.snapcompact?.[
		SNAPCOMPACT_PRESERVE_KEY
	] as Archive;
	expect(archive.frames.length).toBeGreaterThan(0);
	expect(archive.frames.every(frame => frame.data === "")).toBe(true);
	expect(archive.text).toContain("turn-0");
	expect(result.tokensAfter).toBe(estimateCompactionTokens(result.messages));
	expect(result.tokensAfter).toBeGreaterThan((archive.text?.length ?? 0) / 10);
});

test("Snapcompact archives tool output before lossy shake and micro passes", async () => {
	const messages = history();
	messages.splice(3, 0, {
		role: "tool",
		content: `${"large output ".repeat(1_000)}MIDDLE_EVIDENCE${" trailing output".repeat(1_000)}`,
		tool_call_id: "call-1",
	});
	const unavailable = async (): Promise<never> => {
		throw new Error("Snapcompact must not call a model");
	};
	const backend: LLMBackend = {
		model: "test",
		generate: unavailable,
		remote: unavailable,
		withModel: () => backend,
	};
	const result = await runCompaction(backend, messages, 50_000, {
		reason: "manual",
		mode: "snapcompact",
		keepRecentTokens: 200,
		frameOptions: { render: false },
	});
	const archive = result.messages[0]?.snapcompact?.[
		SNAPCOMPACT_PRESERVE_KEY
	] as Archive;
	expect(result.changed).toBe(true);
	expect(archive.text).toContain("MIDDLE_EVIDENCE");
	expect(messages[3]?.content).toContain("MIDDLE_EVIDENCE");
});

test("rendered frame cost is included exactly once in compaction results", async () => {
	const result = await compactToFit(history() as CompactableMessage[], {
		triggerTokens: 0,
		settings: {
			mode: "snapcompact",
			keepRecentTokens: 200,
			frameOptions: { render: true },
		},
	});
	const archive = result.messages[0]?.snapcompact?.[
		SNAPCOMPACT_PRESERVE_KEY
	] as Archive;
	expect(archive.frames.some(frame => frame.data.length > 0)).toBe(true);
	expect(result.tokensAfter).toBe(estimateCompactionTokens(result.messages));
});
