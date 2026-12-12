import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { getProjectPromptDirs } from "../../application/resources/resource-directories.ts";
import { loadPrompts } from "../../features/prompts/loader.ts";

test("nearest project prompt overrides parent and the project config directory wins locally", async () => {
	const root = await mkdtemp(
		path.join(tmpdir(), "logician-prompt-precedence-"),
	);
	const child = path.join(root, "child");
	try {
		for (const directory of [
			path.join(root, "prompts"),
			path.join(child, "prompts"),
			path.join(child, ".logician", "prompts"),
		])
			await mkdir(directory, { recursive: true });
		await writeFile(path.join(root, "prompts", "example.md"), "parent");
		await writeFile(path.join(child, "prompts", "example.md"), "child");
		const directories = getProjectPromptDirs(child).filter(directory =>
			directory.startsWith(root + path.sep),
		);
		const first = await loadPrompts(directories);
		expect(first.find(prompt => prompt.name === "example")?.content).toBe(
			"child",
		);
		await writeFile(
			path.join(child, ".logician", "prompts", "example.md"),
			"child config",
		);
		const second = await loadPrompts(directories);
		expect(second.find(prompt => prompt.name === "example")?.content).toBe(
			"child config",
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("home prompt path keeps local precedence when it also appears as a global default", () => {
	const directories = getProjectPromptDirs(homedir());
	const hidden = path.join(homedir(), ".logician", "prompts");
	const plain = path.join(homedir(), "prompts");
	expect(directories.indexOf(hidden)).toBeGreaterThan(
		directories.indexOf(plain),
	);
	expect(directories.filter(directory => directory === hidden)).toHaveLength(1);
});
