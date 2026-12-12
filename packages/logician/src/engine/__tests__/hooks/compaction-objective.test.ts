import { test } from "bun:test";
import assert from "node:assert/strict";
import type { Message } from "../../contracts/messages.ts";
import { buildBuiltinHooks } from "../../hooks/defaults/builtin-hooks.ts";

test("ordinary compaction and repeated-reset recovery retain the full submitted request", async () => {
	const objective = `${"Implement the requested change. ".repeat(200)}FINAL REQUIREMENT: preserve the public interface.`;
	let compactions = 0;
	const hooks = buildBuiltinHooks({
		config: {
			baseUrl: "http://fake",
			model: "fake",
			executionProfile: "autonomous",
			proactiveCompactionEnabled: true,
			taskLedger: {
				snapshot: () => [
					{
						id: 1,
						subject: "unfinished implementation",
						status: "in_progress",
					},
				],
			},
		},
		contextWindowTokens: () => 100,
		toolDefs: () => [],
		compactContext: async () => {
			compactions++;
			return {
				changed: true,
				tokensBefore: 10000,
				tokensAfter: 5,
				messages: [
					{ role: "system", content: "policy" },
					{ role: "user", content: "short summary omitting the request" },
				],
			};
		},
	});
	const messages: Message[] = [
		{ role: "system", content: "policy" },
		{ role: "user", content: "old unrelated request" },
		{
			role: "user",
			content: "old unrelated constraint",
			details: { logicianQueuedInput: "old" },
		},
		{ role: "user", content: objective },
		{ role: "tool", content: "evidence ".repeat(1000) },
	];
	const first = await hooks.prepareNextTurn?.({
		messages,
		iteration: 1,
		hadToolCalls: true,
	});
	assert.ok(first?.compacted);
	assert.equal(
		first.messages?.filter(message => message.content === objective).length,
		1,
	);
	const correction: Message = {
		role: "user",
		content: "Keep the migration reversible",
		details: { logicianQueuedInput: "correction-1" },
	};
	const second = await hooks.prepareNextTurn?.({
		messages: [
			...(first.messages ?? []),
			correction,
			{ role: "tool", content: "more evidence ".repeat(1000) },
		],
		iteration: 4,
		hadToolCalls: true,
	});
	assert.ok(second?.compacted);
	assert.equal(
		second.messages?.filter(message => message.content === objective).length,
		1,
	);
	assert.equal(
		second.messages?.some(message =>
			message.content?.startsWith("[autonomous-checkpoint]"),
		),
		true,
	);
	assert.equal(second.messages?.at(-1)?.content, correction.content);
	assert.equal(
		second.messages?.some(
			message => message.content === "old unrelated constraint",
		),
		false,
	);
	assert.equal(compactions, 2);
});
