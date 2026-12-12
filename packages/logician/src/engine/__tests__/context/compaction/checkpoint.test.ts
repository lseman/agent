import { test } from "bun:test";
import assert from "node:assert/strict";
import {
	checkpointObjectiveFromMessages,
	resetToRunCheckpoint,
	retainCheckpointObjective,
} from "../../../context/compaction/history/checkpoint.ts";
import type { Message } from "../../../contracts/messages.ts";

test("repeated checkpoints preserve the full current request and images without nesting the handoff", () => {
	const request: Message = {
		role: "user",
		content: `${"requirement ".repeat(500)}FINAL REQUIREMENT`,
		images: [{ data: "fixture-image", mimeType: "image/png" }],
	};
	const first = resetToRunCheckpoint(
		[
			{ role: "system", content: "policy" },
			{ role: "user", content: "old task" },
			request,
			{ role: "assistant", content: "working" },
		],
		[],
	);
	const second = resetToRunCheckpoint(first, []);
	for (const result of [first, second]) {
		assert.equal(result[0]?.content, "policy");
		assert.equal(result[1]?.content, request.content);
		assert.deepEqual(result[1]?.images, request.images);
		assert.equal(
			result.filter(message =>
				message.content?.startsWith("[autonomous-checkpoint]"),
			).length,
			1,
		);
		assert.equal(
			checkpointObjectiveFromMessages(result)?.content,
			request.content,
		);
	}
});

test("ordinary compaction retains the anchored request once and keeps newer context", () => {
	const request: Message = { role: "user", content: "Original full objective" };
	const compacted: Message[] = [
		{ role: "system", content: "policy" },
		{ role: "user", content: "summary" },
		{ role: "assistant", content: "recent" },
	];
	const once = retainCheckpointObjective(compacted, request);
	const twice = retainCheckpointObjective(once, request);
	assert.deepEqual(twice, once);
	assert.equal(compacted.length, 3);
	assert.equal(once[1]?.content, request.content);
	assert.equal(once.at(-1)?.content, "recent");
});

test("checkpoint summaries bound task and evidence text while retaining failure metadata", () => {
	const tasks = Array.from({ length: 1000 }, (_, id) => ({
		id,
		subject: "x".repeat(10000),
		status: id < 990 ? "completed" : "in_progress",
	}));
	const result = resetToRunCheckpoint(
		[
			{ role: "user", content: "fix all tasks" },
			{
				role: "tool",
				name: "verify",
				tool_call_id: "verify-1",
				content: `head ${"x".repeat(10000)} ERROR AT END`,
				details: { exitCode: 1, status: "failed", isError: true },
			},
		],
		tasks,
	);
	const generated = result.at(-1)?.content ?? "";
	assert.ok(generated.length < 17000);
	const data = JSON.parse(generated.split("\n\n").at(-1) ?? "") as {
		tasks: Array<{ status: string }>;
		omittedTasks: number;
		unfinishedTasks: number;
		recentToolEvidence: Array<{
			content: string;
			exitCode: number;
			status: string;
			callId: string;
		}>;
	};
	assert.equal(data.tasks.length, 32);
	assert.equal(data.tasks[0]?.status, "in_progress");
	assert.equal(data.omittedTasks, 968);
	assert.equal(data.unfinishedTasks, 10);
	assert.equal(data.recentToolEvidence[0]?.exitCode, 1);
	assert.equal(data.recentToolEvidence[0]?.callId, "verify-1");
	assert.match(data.recentToolEvidence[0]?.content ?? "", /ERROR AT END/);
});

test("queued corrections remain verbatim and ordered after historical checkpoint data", () => {
	const objective: Message = {
		role: "user",
		content: "Build the requested interface",
	};
	const corrections: Message[] = [
		{
			role: "user",
			content: "Use blue",
			details: { logicianQueuedInput: "one" },
		},
		{
			role: "user",
			content: "Use red instead",
			details: { logicianQueuedInput: "two" },
		},
		{
			role: "user",
			content: "Use blue",
			details: { logicianQueuedInput: "three" },
		},
	];
	const source = [objective, ...corrections];
	const first = resetToRunCheckpoint(source, [], objective, corrections);
	const second = resetToRunCheckpoint(first, [], objective, corrections);
	for (const result of [
		first,
		second,
		retainCheckpointObjective(first, objective, corrections),
	]) {
		assert.equal(result[0]?.content, objective.content);
		assert.deepEqual(
			result.slice(-3).map(message => message.content),
			corrections.map(message => message.content),
		);
		assert.equal(result.length, 5);
		assert.equal(
			checkpointObjectiveFromMessages(result)?.content,
			objective.content,
		);
	}
});
