import { expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { formatStartupMessage } from "../application/startup/message.ts";
import { initTheme } from "../terminal/theme.ts";

const options = { project: "workspace", themeName: "dark" };

test("startup summary is compact and deterministic", () => {
	initTheme("dark");
	const state = { model: "local-model", mcp_deferred: true };
	const message = formatStartupMessage(state, options);
	expect(formatStartupMessage(state, options)).toBe(message);
	const plain = stripVTControlCharacters(message);
	expect(plain.split("\n")).toHaveLength(7);
	expect(plain).toContain("◆ Logician  ·  local-model");
	expect(plain).toContain("/ commands   @ files   ! bash   $ Python");
	expect(plain).toContain("MCP deferred");
	expect(plain).toContain("/sessions resume");
	expect(plain).not.toMatch(/0 plugins|0 skills|0 hooks|web search off/);
});

test("startup summary preserves integration notices and hook messages", () => {
	initTheme("dark");
	const message = stripVTControlCharacters(
		formatStartupMessage(
			{
				model: "local-model",
				loaded_skills: [{ slash_name: "review" }],
				startup_hook_errors: ["Hook failed to start"],
				mcp_errors: ["Server unavailable"],
				startup_hook_initial_message: "Initial instructions",
				startup_hook_messages: [
					{ plugin_name: "Review plugin", content: "Review instructions" },
				],
				startup_hook_contexts: ["Legacy duplicate"],
			},
			options,
		),
	);
	expect(message).toContain("/review");
	expect(message).toContain("Notice: Hook failed to start");
	expect(message).toContain("Notice: Server unavailable");
	expect(message).toContain("Initial instructions");
	expect(message).toContain("Review plugin");
	expect(message).toContain("Review instructions");
	expect(message).not.toContain("Legacy duplicate");
	const fallback = stripVTControlCharacters(
		formatStartupMessage(
			{ startup_hook_contexts: ["Legacy context"] },
			options,
		),
	);
	expect(fallback).toContain("Startup hook 1");
	expect(fallback).toContain("Legacy context");
});

test("large skill catalogs leave room for keyboard help", () => {
	initTheme("dark");
	const text = stripVTControlCharacters(
		formatStartupMessage(
			{
				loaded_skills: Array.from({ length: 100 }, (_, i) => ({
					slash_name: `tool-${i}`,
				})),
			},
			options,
		),
	);
	expect(text).toContain("100 skills");
	expect(text).not.toContain("/tool-");
	expect(text).toContain("Ctrl+P act/plan");
});
