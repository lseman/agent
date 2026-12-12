import { expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createRuntimeCfgHandler } from "../../application/configuration/runtime-cfg.ts";
import type { RuntimeEvent } from "../../engine/contracts/events.ts";
import { InteractionGateway } from "../../features/interactions/interaction-gateway.ts";
import { parseInternalUrl } from "../../resources/parse.ts";

test("configuration approval cancellation releases the question and rejects late answers", async () => {
	const root = mkdtempSync("/tmp/logician-runtime-cfg-");
	const patches: unknown[] = [];
	const requested = Promise.withResolvers<string>();
	const gateway = new InteractionGateway({
		mode: "ask",
		emit: event => {
			if (event.type === "question_request")
				requested.resolve(event.questionId);
		},
	});
	const handler = createRuntimeCfgHandler({
		cwd: root,
		trusted: false,
		applyLive: patch => patches.push(patch),
		requestQuestion: (context, signal) =>
			gateway.requestQuestion(context, signal),
	});
	const controller = new AbortController();
	try {
		const current = await handler.resolve(
			parseInternalUrl("cfg://temperature"),
		);
		const previous = Number(
			/^temperature:\s*([0-9.]+)/m.exec(current.content)?.[1],
		);
		expect(Number.isFinite(previous)).toBe(true);
		const changing = handler
			.write(
				parseInternalUrl("cfg://temperature"),
				previous === 0 ? "0.1" : "0",
				{ signal: controller.signal },
			)
			.catch(error => error);
		const id = await requested.promise;
		controller.abort();
		expect(await changing).toBe(controller.signal.reason);
		expect(gateway.respondToQuestion(id, "session")).toBe(false);
		expect(patches).toEqual([]);
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	} finally {
		controller.abort();
		gateway.denyPending();
		rmSync(root, { recursive: true, force: true });
	}
});

test("questions remove cancellation listeners on answer and skip pre-aborted requests", async () => {
	const events: RuntimeEvent[] = [];
	const gateway = new InteractionGateway({
		mode: "ask",
		emit: event => events.push(event),
	});
	const controller = new AbortController();
	const pending = gateway.requestQuestion({ questions: [] }, controller.signal);
	const request = events.find(event => event.type === "question_request");
	if (request?.type !== "question_request") throw new Error("Missing question");
	expect(gateway.respondToQuestion(request.questionId, "once")).toBe(true);
	expect(await pending).toBe("once");
	expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	expect(
		await gateway.requestQuestion({ questions: [] }, AbortSignal.abort()),
	).toBe("__dismissed__");
	expect(events).toHaveLength(1);
});

test("withdrawn questions notify clients once and reject late answers", async () => {
	const events: RuntimeEvent[] = [];
	const gateway = new InteractionGateway({
		mode: "ask",
		emit: event => {
			events.push(event);
		},
	});
	const controller = new AbortController();
	const pending = gateway.requestQuestion({ questions: [] }, controller.signal);
	const request = events[0];
	if (request?.type !== "question_request") throw new Error("Missing request");
	controller.abort();
	gateway.denyPending();
	expect(await pending).toBe("__dismissed__");
	expect(events.filter(event => event.type === "question_cancelled")).toEqual([
		{ type: "question_cancelled", questionId: request.questionId },
	]);
	expect(gateway.respondToQuestion(request.questionId, "once")).toBe(false);
	const answered = gateway.requestQuestion({ questions: [] });
	const next = events.at(-1);
	if (next?.type !== "question_request")
		throw new Error("Missing next request");
	gateway.respondToQuestion(next.questionId, "once");
	expect(await answered).toBe("once");
	expect(
		events.filter(event => event.type === "question_cancelled"),
	).toHaveLength(1);
});

test("synchronous cancellation during question publication emits withdrawal once", async () => {
	const controller = new AbortController();
	const events: RuntimeEvent[] = [];
	const gateway = new InteractionGateway({
		mode: "ask",
		emit: event => {
			events.push(event);
			if (event.type === "question_request") controller.abort();
		},
	});
	expect(
		await gateway.requestQuestion({ questions: [] }, controller.signal),
	).toBe("__dismissed__");
	expect(events.map(event => event.type)).toEqual([
		"question_request",
		"question_cancelled",
	]);
});
