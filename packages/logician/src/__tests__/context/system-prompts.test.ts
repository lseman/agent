import { describe, expect, it } from "bun:test";
import { composer } from "../../context/system-prompts/composer.ts";
import { getAllModules } from "../../context/system-prompts/registry.ts";

describe("modular prompt system", () => {
	it("registry loads all .md files", () => {
		const modules = getAllModules();
		expect(modules.length).toBeGreaterThan(0);
		// Check known modules exist
		const ids = modules.map(m => m.id);
		expect(ids).toContain("00-conventions");
		expect(ids).toContain("01-identity");
		expect(ids).toContain("08-critical");
	});

	it("composer assembles all modules in order", () => {
		const prompt = composer().assemble();
		expect(prompt.length).toBeGreaterThan(1000);
		// Check key content is present
		expect(prompt).toContain("RFC 2119");
		expect(prompt).toContain("You are Logician");
		expect(prompt).toContain("§ Critical");
	});

	it("composer excludes modules correctly", () => {
		const prompt = composer({ exclude: ["01-identity"] }).assemble();
		expect(prompt).not.toContain("You are Logician");
		// Other modules still present
		expect(prompt).toContain("RFC 2119");
	});

	it("composer includes only specified modules", () => {
		const prompt = composer({
			include: ["00-conventions", "01-identity"],
		}).assemble();
		expect(prompt).toContain("RFC 2119");
		expect(prompt).toContain("You are Logician");
		expect(prompt).not.toContain("§ Critical");
	});

	it("template substitution works", () => {
		const prompt = composer().assembleWithTemplate({
			mcpWorkflow: "MCP workflow here",
			webSection: "web section here",
		});
		expect(prompt).toContain("MCP workflow here");
		expect(prompt).toContain("web section here");
	});

	it("inserts template values literally without expanding nested placeholders", () => {
		const value = "$& $$ $` $' {webSection}";
		const prompt = composer({
			include: ["03-tools", "08-critical"],
		}).assembleWithTemplate({ mcpWorkflow: value, webSection: "web policy" });
		expect(prompt).toContain(value);
		expect(prompt).toContain("web policy");
		expect(prompt).not.toContain("{mcpWorkflow}");
	});

	it("modules are sorted by numeric prefix", () => {
		const modules = getAllModules();
		const ids = modules.map(m => m.id);
		// Verify ascending order
		for (let i = 1; i < ids.length; i++) {
			expect(ids[i] > ids[i - 1]).toBe(true);
		}
	});
});

it("default and modular prompts ship the same policy for identical capabilities", async () => {
	const { buildStaticSystemPromptPrefix } = await import(
		"../../context/system-prompt.ts"
	);
	const options = { cwd: "/workspace", selectedTools: [], contextFiles: [] };
	expect(buildStaticSystemPromptPrefix(options).trim()).toBe(
		buildStaticSystemPromptPrefix({ ...options, useModules: true }).trim(),
	);
});
