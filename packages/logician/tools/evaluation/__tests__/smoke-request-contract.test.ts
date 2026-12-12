import { expect, test } from "bun:test";
import { smokeRequestErrors } from "../smoke/request-contract.ts";

const call = {
	id: "one",
	type: "function",
	function: { name: "read", arguments: "{}" },
};
const assistant = { role: "assistant", content: null, tool_calls: [call] };
const result = { role: "tool", content: "file text", tool_call_id: "one" };
const request = (messages: unknown[]) => ({
	model: "scripted-harness",
	stream: true,
	messages,
});

test("smoke request contract accepts correlated parallel tool results", () => {
	expect(
		smokeRequestErrors([
			request([
				{ role: "user", content: "work" },
				{ ...assistant, tool_calls: [call, { ...call, id: "two" }] },
				{ ...result, tool_call_id: "two" },
				result,
			]),
		]),
	).toEqual([]);
});

test("tool-only assistant content may be omitted", () => {
	expect(
		smokeRequestErrors([
			request([{ ...assistant, content: undefined }, result]),
		]),
	).toEqual([]);
});

test("smoke request contract rejects missing, orphaned, repeated and interrupted results", () => {
	for (const messages of [
		[assistant],
		[result],
		[assistant, result, result],
		[assistant, { role: "user", content: "interrupt" }, result],
		[{ ...assistant, tool_calls: [call, call] }, result],
	]) {
		expect(smokeRequestErrors([request(messages)]).length).toBeGreaterThan(0);
	}
});

test("smoke request contract rejects malformed payloads and empty observations", () => {
	for (const payload of [
		{},
		{ ...request([]), model: "wrong" },
		request([{ role: "invalid", content: "x" }]),
		request([{ role: "user", content: 42 }]),
		{ ...request([{ role: "user", content: "work" }]), stream: false },
	]) {
		expect(smokeRequestErrors([payload]).length).toBeGreaterThan(0);
	}
	expect(smokeRequestErrors([])).toEqual(["no provider requests"]);
});
