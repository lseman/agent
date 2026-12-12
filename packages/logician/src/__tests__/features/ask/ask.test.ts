import { test } from "bun:test";
import assert from "node:assert/strict";
import { ask } from "../../../features/ask/index.ts";

void test("ask sends canonical multi-question requests", async () => {
	const result = await ask.execute(
		{
			questions: [
				{
					id: "scope",
					header: "Scope",
					question: "Choose a scope",
					choices: [{ value: "small", label: "Small" }],
				},
				{
					id: "tests",
					header: "Tests",
					question: "Choose validation",
					choices: [{ value: "full", label: "Full suite" }],
				},
			],
		},
		{
			onQuestionRequest: async ({ questions }) => {
				assert.deepEqual(
					questions.map(question => question.id),
					["scope", "tests"],
				);
				return '{"scope":"small","tests":"full"}';
			},
		},
	);
	assert.equal(result, 'User responded: {"scope":"small","tests":"full"}');
});

void test("ask rejects removed single-question arguments", async () => {
	const prepared = ask.prepareArguments?.({
		question: "Continue?",
		choices: [{ value: "yes", label: "Yes" }],
	});
	assert.deepEqual(prepared, { questions: undefined });
	assert.match(
		String(await ask.execute(prepared ?? {}, {})),
		/requires at least one choice/,
	);
});

void test("ask passes multi and recommended through, and only when recommended matches a real choice", async () => {
	const result = await ask.execute(
		{
			questions: [
				{
					id: "tags",
					question: "Which apply?",
					multi: true,
					recommended: "bug",
					choices: [
						{ value: "bug", label: "Bug" },
						{ value: "perf", label: "Performance" },
					],
				},
				{
					id: "scope",
					question: "Which scope?",
					recommended: "does-not-exist",
					choices: [{ value: "small", label: "Small" }],
				},
			],
		},
		{
			onQuestionRequest: async ({ questions }) => {
				assert.equal(questions[0]?.multi, true);
				assert.equal(questions[0]?.recommended, "bug");
				// A recommended value with no matching choice is dropped rather
				// than passed through as a dangling reference.
				assert.equal(questions[1]?.recommended, undefined);
				return "ok";
			},
		},
	);
	assert.equal(result, "User responded: ok");
});

void test("ask with allowOther appends a reserved free-text choice", async () => {
	const result = await ask.execute(
		{
			questions: [
				{
					id: "reason",
					question: "Why?",
					allowOther: true,
					choices: [{ value: "a", label: "Option A" }],
				},
			],
		},
		{
			onQuestionRequest: async ({ questions }) => {
				const choices = questions[0]?.choices ?? [];
				assert.equal(choices.length, 2);
				const other = choices[1];
				assert.equal(other?.isFreeText, true);
				assert.equal(other?.label, "Other (type your own)");
				return "custom answer";
			},
		},
	);
	assert.equal(result, "User responded: custom answer");
});

void test("ask with allowOther and no other choices is still valid (free-text-only question)", async () => {
	const result = await ask.execute(
		{
			questions: [
				{ id: "reason", question: "Why?", allowOther: true, choices: [] },
			],
		},
		{
			onQuestionRequest: async ({ questions }) => {
				assert.equal(questions[0]?.choices.length, 1);
				return "typed answer";
			},
		},
	);
	assert.equal(result, "User responded: typed answer");
});

void test("ask requires stable unique question ids", async () => {
	const result = await ask.execute(
		{
			questions: [
				{
					id: "same",
					question: "First?",
					choices: [{ value: "a", label: "A" }],
				},
				{
					id: "same",
					question: "Second?",
					choices: [{ value: "b", label: "B" }],
				},
			],
		},
		{},
	);
	assert.match(String(result), /ids must be unique/);
});

const cancellableQuestion = {
	questions: [
		{
			id: "scope",
			question: "Choose",
			choices: [{ value: "small", label: "Small" }],
		},
	],
};

void test("ask aborts an uncooperative question callback and ignores its late answer", async () => {
	const controller = new AbortController();
	const entered = Promise.withResolvers<AbortSignal | undefined>();
	const answer = Promise.withResolvers<string>();
	const pending = ask
		.execute(cancellableQuestion, {
			signal: controller.signal,
			onQuestionRequest: (_context, signal) => {
				entered.resolve(signal);
				return answer.promise;
			},
		})
		.catch(error => error);
	const signal = await entered.promise;
	const reason = new Error("cancel ask");
	controller.abort(reason);
	assert.equal(await pending, reason);
	assert.equal(signal?.aborted, true);
	answer.resolve("late answer");
	await Promise.resolve();
});

void test("ask cancellation reaches the live question gateway and withdraws its popup", async () => {
	const { InteractionGateway } = await import(
		"../../../features/interactions/interaction-gateway.ts"
	);
	const events: Array<{ type: string }> = [];
	const requested = Promise.withResolvers<void>();
	const gateway = new InteractionGateway({
		mode: "ask",
		emit: event => {
			events.push(event);
			if (event.type === "question_request") requested.resolve();
		},
	});
	const controller = new AbortController();
	const pending = ask
		.execute(cancellableQuestion, {
			signal: controller.signal,
			onQuestionRequest: (context, signal) =>
				gateway.requestQuestion(context, signal),
		})
		.catch(error => error);
	await requested.promise;
	controller.abort();
	assert.equal(await pending, controller.signal.reason);
	assert.deepEqual(
		events.map(event => event.type),
		["question_request", "question_cancelled"],
	);
	assert.equal(gateway.respondToQuestion("question-1", "late answer"), false);
});

void test("pre-cancelled ask does not publish a question", async () => {
	const controller = new AbortController();
	controller.abort();
	let requested = false;
	const result = await ask
		.execute(cancellableQuestion, {
			signal: controller.signal,
			onQuestionRequest: async () => {
				requested = true;
				return "answer";
			},
		})
		.catch(error => error);
	assert.equal(result, controller.signal.reason);
	assert.equal(requested, false);
});

void test("a registry tool deadline withdraws the real question gateway request", async () => {
	const { ToolRegistry } = await import("../../../engine/index.ts");
	const { InteractionGateway } = await import(
		"../../../features/interactions/interaction-gateway.ts"
	);
	const events: Array<{ type: string }> = [];
	const gateway = new InteractionGateway({
		mode: "ask",
		emit: event => {
			events.push(event);
		},
	});
	const registry = new ToolRegistry({
		defaultToolTimeoutMs: 30,
		cache: null,
		onQuestionRequest: (context, signal) =>
			gateway.requestQuestion(context, signal),
	});
	registry.register(ask);
	const result = await registry.execute({
		id: "ask-timeout",
		name: "ask",
		arguments: JSON.stringify(cancellableQuestion),
	});
	assert.equal(result.isError, true);
	assert.match(result.content, /timed out/);
	assert.deepEqual(
		events.map(event => event.type),
		["question_request", "question_cancelled"],
	);
	assert.equal(gateway.respondToQuestion("question-1", "late"), false);
});
