import { expect, test } from "bun:test";
import {
	highlight,
	highlightAuto,
} from "../../utilities/syntax-highlighter.ts";

const plain = (text: string) =>
	text.replace(new RegExp("\\u001b\\[[\\d;]*m", "g"), "");

test("unknown and explicitly plain languages preserve the source", () => {
	const code = "unknown  content\n  indented";
	expect(highlight(code, "made-up-language").value).toBe(code);
	expect(highlight(code, "TEXT").value).toBe(code);
});

test("language labels normalize case and support coding-oriented grammars", () => {
	for (const [language, code] of [
		["C++", "int main() { return 0; }"],
		["Dockerfile", "FROM ubuntu:24.04\nRUN echo hello"],
		["nix", "let answer = 42; in answer"],
		["dart", "void main() { print('hello'); }"],
		["cmake", "project(example)"],
		["svelte", "<h1>Hello</h1>"],
	]) {
		const result = highlight(code, language);
		expect(plain(result.value)).toBe(code);
		expect(result.value).not.toBe(code);
	}
});

test("large inputs remain plain instead of running unbounded grammar detection", () => {
	const code = "const value = 42;\n".repeat(15_000);
	expect(highlight(code, "typescript").value).toBe(code);
	expect(highlightAuto(code).value).toBe(code);
});
