import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { name as packageName } from "../../../package.json";
import { hookExample, nativeFixtureEvents } from "./examples.ts";

type Recipe = {
	description: string;
	event: string;
	body: string;
	fixture: object;
};
const recipes: Record<string, Recipe> = {
	"verify-tests": {
		description: "Remind the agent to resolve a failed Bun test run",
		event: "tool_result",
		body: `api.afterTool("bash", ({ command }, _ctx, result) => {
    if (command !== "bun test" || !result.isError) return undefined;
    return { content: result.content + "\\nFix the failure and rerun bun test before reporting success." };
  });`,
		fixture: {
			toolName: "bash",
			toolCallId: "test",
			input: { command: "bun test" },
			content: "1 failing test",
			isError: true,
		},
	},
	"notify-write": {
		description: "Notify the session after a successful write",
		event: "tool_result",
		body: `api.afterTool("write", ({ path }, ctx, result) => {
    if (!result.isError) ctx.ui.notify("Wrote " + path, "info");
    return undefined;
  });`,
		fixture: {
			toolName: "write",
			toolCallId: "write",
			input: { path: "notes.md", content: "Hello" },
			content: "Written",
			isError: false,
		},
	},
	"format-json": {
		description: "Indent valid JSON on full file writes",
		event: "tool_call",
		body: `api.beforeTool("write", input => {
    if (input.append || !input.path.endsWith(".json")) return undefined;
    try {
      const content = JSON.stringify(JSON.parse(input.content), null, 2) + "\\n";
      return { args: { ...input, content } };
    } catch {
      return { block: true, reason: "Fix the invalid JSON before writing." };
    }
  });`,
		fixture: {
			toolName: "write",
			toolCallId: "format",
			input: { path: "demo.json", content: '{"ready":true}' },
		},
	},
};

/** List the built-in recipes with their descriptions, as `logician hooks recipes`. */
export function recipeList() {
	return [
		hookExample([]).split("\n\n")[0],
		...Object.entries(recipes).map(
			([name, item]) => `${name}  ${item.description}`,
		),
		"",
		"Create a starter with logician hooks init <recipe> [directory]",
	].join("\n");
}

/**
 * Scaffold `<directory>/<name>.ts` plus a fixture for recipe `name`, and print
 * the test command that verifies it. Refuses to write into an existing directory.
 *
 * await initHook(["verify-tests", "my-hook"], process.cwd())
 */
export async function initHook(args: string[], cwd: string) {
	const [name = "tool_call", directory = `hook-${name}`] = args;
	const custom = Object.hasOwn(recipes, name) ? recipes[name] : undefined;
	if (args.length > 2 || (!custom && !nativeFixtureEvents.includes(name)))
		throw new Error("Choose a recipe with logician hooks recipes");
	const event = custom?.event ?? name;
	const source = custom
		? `import type { ExtensionAPI } from "${packageName}/hooks";

export default function (api: ExtensionAPI) {
  ${custom.body}
}`
		: hookExample([name]);
	const fixture = custom
		? JSON.stringify(custom.fixture, null, 2)
		: hookExample([name, "--fixture"]);
	const dir = path.resolve(cwd, directory);
	try {
		await mkdir(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST")
			throw new Error(
				`Directory already exists. Choose a new directory to avoid overwriting ${dir}`,
			);
		throw error;
	}
	const file = path.join(dir, `${name}.ts`);
	const input = path.join(dir, "fixture.json");
	await writeFile(file, `${source}\n`, { flag: "wx" });
	await writeFile(input, `${fixture}\n`, { flag: "wx" });
	const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
	return [
		`Created ${file} and ${input}`,
		"Review the factory before running this test.",
		`logician hooks test ${event} ${quote(input)} --extension ${quote(file)}`,
		"To activate, copy only the TypeScript file into .logician/extensions/ and run /reload.",
	].join("\n");
}
