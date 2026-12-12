import { expect, test } from "bun:test";
import { inspectContext } from "../../context/context-inspector.ts";

const systemPrompt = "Runtime instructions. ".repeat(500);
const input = {
	systemPrompt,
	memoryContext: "",
	toolDefinitions: [],
	messages: [],
};

test("inspection counts the separately rendered system prompt exactly once", () => {
	const without = inspectContext({ ...input, systemPrompt: "" });
	const separate = inspectContext(input);
	const embedded = inspectContext({
		...input,
		messages: [{ role: "system", content: systemPrompt }],
	});
	expect(separate.tokens).toBeGreaterThan(without.tokens + 1000);
	expect(embedded.tokens).toBe(separate.tokens);
	expect(
		embedded.sources.find(source => source.name === "Conversation")?.detail,
	).toBe("0 messages");
});

test("inspection measures the current rendered prompt rather than stale system history", () => {
	const current = inspectContext(input);
	const stale = inspectContext({
		...input,
		messages: [{ role: "system", content: "obsolete".repeat(5000) }],
	});
	expect(stale.tokens).toBe(current.tokens);
	expect(stale.text).not.toContain("obsolete");
});

test("an empty rendered system zone excludes stale hidden system history", () => {
	const empty = inspectContext({ ...input, systemPrompt: "" });
	const hidden = inspectContext({
		...input,
		systemPrompt: "",
		messages: [{ role: "system", content: systemPrompt }],
	});
	expect(hidden.tokens).toBe(empty.tokens);
	expect(hidden.text).not.toContain(systemPrompt);
});
