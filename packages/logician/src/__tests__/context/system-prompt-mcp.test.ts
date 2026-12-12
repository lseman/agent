import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSystemPrompt } from "../../context/system-prompt.ts";
import type { Tool } from "../../engine/index.ts";

function isolatedPrompt(selectedTools: Tool[]): string {
	const root = mkdtempSync(join(tmpdir(), "logician-mcp-prompt-"));
	try {
		return buildSystemPrompt({
			cwd: root,
			agentDir: root,
			selectedTools,
		}).split("<project_context>")[0];
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

void test("system prompt discovers connected tools without guessing their roles", () => {
	const fullDescription =
		"Execute repository commands while retaining only relevant output, avoiding large raw command results in the model context.";
	const mcpTool: Tool = {
		name: "ctx_execute",
		label: "MCP: Context execute",
		description: fullDescription,
		promptSnippet: fullDescription,
		promptGuidelines: [
			"Use ctx_execute for repository commands with potentially large output.",
		],
		parameters: { type: "object", properties: {} },
		execute: async () => "ok",
	};
	const fffGrepTool: Tool = {
		name: "fff__grep",
		label: "MCP: Grep (fff)",
		description:
			"Search repository file contents using the fff index and return focused matches.",
		parameters: { type: "object", properties: {} },
		execute: async () => "ok",
	};
	const grepTool: Tool = {
		name: "grep",
		label: "Grep",
		description: "Search file contents.",
		parameters: { type: "object", properties: {} },
		execute: async () => "ok",
	};
	const bashTool: Tool = {
		name: "bash",
		label: "Bash",
		description: "Run a shell command.",
		parameters: { type: "object", properties: {} },
		execute: async () => "ok",
	};

	const prompt = isolatedPrompt([grepTool, bashTool, mcpTool, fffGrepTool]);

	assert.doesNotMatch(
		prompt,
		/Use ctx_execute for repository commands with potentially large output\./,
	);
	assert.doesNotMatch(prompt, /Guidelines:/);
	assert.match(prompt, /2 MCP tools are connected/);
	assert.match(
		prompt,
		/Use search_tools to discover capabilities relevant to the task/,
	);
	assert.match(prompt, /inspect their schemas before calling them/);
	assert.match(prompt, /Discovery does not bypass permissions/);
	assert.doesNotMatch(prompt, /ctx_execute|fff__grep/);
	assert.ok(prompt.indexOf("Connected tools:") < prompt.indexOf("§ Workflow"));
});

void test("system prompt omits MCP policy when no MCP tools are available", () => {
	const localTool: Tool = {
		name: "grep",
		label: "Grep",
		description: "Search file contents.",
		parameters: { type: "object", properties: {} },
		execute: async () => "ok",
	};

	const prompt = isolatedPrompt([localTool]);

	assert.doesNotMatch(prompt, /Connected tools:/);
	assert.match(
		prompt,
		/Prefer a specialized tool when it covers the operation/,
	);
});

void test("connected-tool guidance has bounded size across catalog sizes", () => {
	const tools: Tool[] = Array.from({ length: 100 }, (_, index) => ({
		name: `calendar_command_${index}`,
		label: "MCP: Calendar command",
		description: "Search calendar context and execute event updates.",
		parameters: { type: "object", properties: {} },
		execute: async () => "ok",
	}));
	const small = isolatedPrompt(tools.slice(0, 1));
	const large = isolatedPrompt(tools);
	assert.equal(large.length - small.length, 2);
	assert.match(large, /100 MCP tools are connected/);
	assert.doesNotMatch(
		large,
		/calendar_command|before bash|Other repository work/,
	);
});

void test("system prompt injects global, ancestor, and project context files", () => {
	const root = mkdtempSync(join(tmpdir(), "logician-context-"));
	const agentDir = join(root, "home", ".logician");
	const workspace = join(root, "workspace");
	const cwd = join(workspace, "packages", "app");
	const projectDir = join(cwd, ".logician");
	const previousExplicit = process.env.LOGICIAN_AGENTS_FILE;

	mkdirSync(agentDir, { recursive: true });
	mkdirSync(projectDir, { recursive: true });
	writeFileSync(join(agentDir, "AGENTS.md"), "global instructions", "utf8");
	writeFileSync(join(agentDir, "SYSTEM.md"), "custom global system", "utf8");
	writeFileSync(join(workspace, "AGENTS.md"), "workspace instructions", "utf8");
	writeFileSync(join(projectDir, "AGENTS.md"), "project instructions", "utf8");
	writeFileSync(
		join(agentDir, "APPEND_SYSTEM.md"),
		"global system append",
		"utf8",
	);
	delete process.env.LOGICIAN_AGENTS_FILE;

	try {
		const prompt = buildSystemPrompt({
			agentDir,
			cwd,
			selectedTools: [],
		});

		assert.match(prompt, /global system append/);
		assert.match(prompt, /^custom global system/);
		assert.match(prompt, /global instructions/);
		assert.match(prompt, /workspace instructions/);
		assert.match(prompt, /project instructions/);
		assert.ok(
			prompt.indexOf("global instructions") <
				prompt.indexOf("workspace instructions"),
		);
		assert.ok(
			prompt.indexOf("workspace instructions") <
				prompt.indexOf("project instructions"),
		);
	} finally {
		if (previousExplicit === undefined) {
			delete process.env.LOGICIAN_AGENTS_FILE;
		} else {
			process.env.LOGICIAN_AGENTS_FILE = previousExplicit;
		}
		rmSync(root, { recursive: true, force: true });
	}
});

void test("system prompt excludes untrusted .logician context", () => {
	const root = mkdtempSync(join(tmpdir(), "logician-untrusted-context-"));
	const agentDir = join(root, "home", ".logician");
	const workspace = join(root, "workspace");
	const projectDir = join(workspace, ".logician");

	mkdirSync(agentDir, { recursive: true });
	mkdirSync(projectDir, { recursive: true });
	writeFileSync(join(agentDir, "AGENTS.md"), "global instructions", "utf8");
	writeFileSync(join(workspace, "AGENTS.md"), "workspace instructions", "utf8");
	writeFileSync(
		join(projectDir, "AGENTS.md"),
		"untrusted instructions",
		"utf8",
	);
	writeFileSync(join(projectDir, "SYSTEM.md"), "untrusted system", "utf8");

	try {
		const prompt = buildSystemPrompt({
			agentDir,
			cwd: workspace,
			loadProjectContext: false,
			selectedTools: [],
		});

		assert.match(prompt, /global instructions/);
		assert.match(prompt, /workspace instructions/);
		assert.doesNotMatch(prompt, /untrusted instructions/);
		assert.doesNotMatch(prompt, /untrusted system/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
