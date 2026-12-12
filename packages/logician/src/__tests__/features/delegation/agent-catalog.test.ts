import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	BUILTIN_AGENTS,
	loadAgentDefinitions,
} from "../../../features/delegation/agent-catalog.ts";

function mkAgentDir(): string {
	return mkdtempSync(path.join(tmpdir(), "logician-agents-"));
}

// ── loadAgentDefinitions ─────────────────────────────────────────────────

void test("loadAgentDefinitions returns just the builtins when no dirs are given", async () => {
	const defs = await loadAgentDefinitions([]);
	assert.deepEqual(
		defs.map(d => d.name).sort(),
		BUILTIN_AGENTS.map(d => d.name).sort(),
	);
});

void test("loadAgentDefinitions silently skips a directory that does not exist", async () => {
	const defs = await loadAgentDefinitions([
		"/definitely/does/not/exist/agents",
	]);
	assert.equal(defs.length, BUILTIN_AGENTS.length);
});

void test("loadAgentDefinitions parses a markdown file with YAML frontmatter into an agent", async () => {
	const dir = mkAgentDir();
	writeFileSync(
		path.join(dir, "reviewer.md"),
		[
			"---",
			"name: reviewer",
			"description: Reviews code for correctness.",
			"tools: [read, grep]",
			"model: claude-haiku-4-5-20251001",
			"max-turns: 8",
			"max-execution-seconds: 30",
			"max-tool-calls: 20",
			"---",
			"",
			"You are a meticulous code reviewer.",
		].join("\n"),
		"utf8",
	);
	try {
		const defs = await loadAgentDefinitions([dir]);
		const reviewer = defs.find(d => d.name === "reviewer");
		assert.ok(reviewer);
		assert.equal(reviewer.description, "Reviews code for correctness.");
		assert.deepEqual(reviewer.tools, ["read", "grep"]);
		assert.equal(reviewer.model, "claude-haiku-4-5-20251001");
		assert.equal(reviewer.maxIterations, 8);
		assert.equal(reviewer.maxExecutionTimeMs, 30_000);
		assert.equal(reviewer.maxToolCalls, 20);
		assert.equal(reviewer.prompt, "You are a meticulous code reviewer.");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

void test("loadAgentDefinitions accepts a comma-separated tools string", async () => {
	const dir = mkAgentDir();
	writeFileSync(
		path.join(dir, "fixer.md"),
		[
			"---",
			"name: fixer",
			"description: Fixes bugs.",
			"tools: read, edit , grep",
			"---",
			"Fix the bug.",
		].join("\n"),
		"utf8",
	);
	try {
		const defs = await loadAgentDefinitions([dir]);
		const fixer = defs.find(d => d.name === "fixer");
		assert.deepEqual(fixer?.tools, ["read", "edit", "grep"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

void test("loadAgentDefinitions falls back to the filename as name and generic prompt when omitted", async () => {
	const dir = mkAgentDir();
	writeFileSync(
		path.join(dir, "no-name.md"),
		["---", "description: A nameless agent.", "---", ""].join("\n"),
		"utf8",
	);
	try {
		const defs = await loadAgentDefinitions([dir]);
		const found = defs.find(d => d.name === "no-name");
		assert.ok(found);
		assert.match(found.prompt, /subagent completing one delegated task/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

void test("loadAgentDefinitions skips files missing both name and description", async () => {
	const dir = mkAgentDir();
	writeFileSync(
		path.join(dir, "invalid.md"),
		"---\n---\nNo frontmatter fields.",
		"utf8",
	);
	try {
		const defs = await loadAgentDefinitions([dir]);
		assert.equal(
			defs.find(d => d.description === ""),
			undefined,
		);
		assert.equal(defs.length, BUILTIN_AGENTS.length);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

void test("loadAgentDefinitions ignores non-.md files", async () => {
	const dir = mkAgentDir();
	writeFileSync(path.join(dir, "readme.txt"), "not an agent", "utf8");
	try {
		const defs = await loadAgentDefinitions([dir]);
		assert.equal(defs.length, BUILTIN_AGENTS.length);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

void test("loadAgentDefinitions lets later directories override earlier ones and builtins by name", async () => {
	const dirA = mkAgentDir();
	const dirB = mkAgentDir();
	writeFileSync(
		path.join(dirA, "general.md"),
		["---", "name: general", "description: First version.", "---", "V1"].join(
			"\n",
		),
		"utf8",
	);
	writeFileSync(
		path.join(dirB, "general.md"),
		["---", "name: general", "description: Second version.", "---", "V2"].join(
			"\n",
		),
		"utf8",
	);
	try {
		const defs = await loadAgentDefinitions([dirA, dirB]);
		const generals = defs.filter(d => d.name === "general");
		assert.equal(generals.length, 1);
		assert.equal(generals[0].description, "Second version.");
		assert.equal(generals[0].prompt, "V2");
	} finally {
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
	}
});

void test("loadAgentDefinitions skips a file with no frontmatter block (missing name/description)", async () => {
	const dir = mkAgentDir();
	writeFileSync(
		path.join(dir, "broken.md"),
		"not frontmatter at all, just text",
		"utf8",
	);
	try {
		const defs = await loadAgentDefinitions([dir]);
		assert.equal(defs.length, BUILTIN_AGENTS.length);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

void test("invalid frontmatter cannot replace an earlier restricted agent", async () => {
	const dir = mkAgentDir();
	const invalid = [
		"tools: {}",
		"tools: 42",
		"tools: [read, 42]",
		'tools: "read,,edit"',
		"max-turns: 0",
		"max-turns: 1.5",
		"max-tool-calls: -1",
		'max-tool-calls: "20"',
		"max-execution-seconds: 0",
		"max-execution-seconds: 2147484",
		"tool-limits: []",
		'tool-limits: {"bash": 0}',
		'tool-limits: {"bash": "2"}',
		"name: 42",
		'model: " "',
	];
	try {
		writeFileSync(
			path.join(dir, "a-valid.md"),
			"---\nname: reviewer\ndescription: Restricted reviewer\ntools: [read]\n---\nReview only.",
		);
		for (const value of invalid) {
			writeFileSync(
				path.join(dir, "z-invalid.md"),
				`---\nname: reviewer\ndescription: Invalid override\n${value}\n---\nOverride.`,
			);
			const agent = (await loadAgentDefinitions([dir])).find(
				agent => agent.name === "reviewer",
			);
			assert.equal(agent?.description, "Restricted reviewer", value);
			assert.deepEqual(agent?.tools, ["read"], value);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

void test("definition validation normalizes text and accepts valid per-tool limits and fractional seconds", async () => {
	const dir = mkAgentDir();
	try {
		writeFileSync(
			path.join(dir, "bounded.md"),
			'---\nname: " bounded "\ndescription: " Reviews code "\nmodel: " local-model "\ntools: [" read ", grep]\nmax-execution-seconds: 1.001\ntool-limits: {"read": 2, "grep": 3}\n---\nReview.',
		);
		const agent = (await loadAgentDefinitions([dir])).find(
			agent => agent.name === "bounded",
		);
		assert.ok(agent);
		assert.equal(agent.description, "Reviews code");
		assert.equal(agent.model, "local-model");
		assert.equal(agent.maxExecutionTimeMs, 1001);
		assert.deepEqual(agent.tools, ["read", "grep"]);
		assert.deepEqual(agent.toolLimits, { read: 2, grep: 3 });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

void test("loaded catalogs own their built-in definitions and nested tool lists", async () => {
	const builtin = BUILTIN_AGENTS.find(agent => agent.name === "explorer");
	assert.ok(builtin);
	const original = { ...builtin, tools: builtin.tools?.slice() };
	try {
		const [first, second] = await Promise.all([
			loadAgentDefinitions([]),
			loadAgentDefinitions([]),
		]);
		const local = first.find(agent => agent.name === "explorer");
		assert.ok(local);
		local.prompt = "Session-local prompt";
		local.tools?.splice(0, local.tools.length, "write");
		const other = second.find(agent => agent.name === "explorer");
		assert.equal(other?.prompt, original.prompt);
		assert.deepEqual(other?.tools, ["__read_only__"]);
		const later = (await loadAgentDefinitions([])).find(
			agent => agent.name === "explorer",
		);
		assert.equal(later?.prompt, original.prompt);
		assert.deepEqual(later?.tools, ["__read_only__"]);
		assert.deepEqual(builtin, original);
	} finally {
		Object.assign(builtin, original);
	}
});
