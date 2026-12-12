import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseFrontmatter } from "../../engine/configuration/frontmatter.ts";

export interface AgentDefinition {
	name: string;
	description: string;
	/** System prompt body. Empty = generic subagent prompt. */
	prompt: string;
	/** Tool-name allowlist. Empty/undefined = all parent tools. */
	tools?: string[];
	/** Optional provider model override for the child. */
	model?: string;
	maxIterations?: number;
	maxExecutionTimeMs?: number;
	maxToolCalls?: number;
	toolLimits?: Record<string, number>;
}

const GENERIC_SUBAGENT_PROMPT =
	"You are a subagent completing one delegated task. Work autonomously — " +
	"you cannot ask the user questions. When done, end with a final message " +
	"that fully reports your findings/results: it is the ONLY thing returned " +
	"to the caller, so include every detail that matters (paths, names, " +
	"conclusions). Do not pad it with process narration. A closing line like " +
	'"the task is complete" with no restated findings returns nothing useful. ' +
	"Restate the actual result in your final response.";

export const BUILTIN_AGENTS: AgentDefinition[] = [
	{
		name: "general",
		description:
			"General-purpose agent with the full tool set. Use for multi-step " +
			"subtasks that need both reading and editing.",
		prompt: GENERIC_SUBAGENT_PROMPT,
	},
	{
		name: "explorer",
		description:
			"Read-only researcher. Locates code, maps structure, answers " +
			'"where/how is X done" questions without modifying anything.',
		prompt:
			`${GENERIC_SUBAGENT_PROMPT}\n\nYou are read-only: explore and report, ` +
			"never modify. Report concrete file paths and line references.",
		// Resolved against the parent registry by readOnly flag at spawn time.
		tools: ["__read_only__"],
	},
];

function validFrontmatter(input: Record<string, unknown>): boolean {
	for (const key of ["name", "description", "model"])
		if (
			input[key] !== undefined &&
			(typeof input[key] !== "string" || !input[key].trim())
		)
			return false;
	const tools = input.tools;
	if (tools !== undefined) {
		const names = typeof tools === "string" ? tools.split(",") : tools;
		if (
			!Array.isArray(names) ||
			names.some(name => typeof name !== "string" || !name.trim())
		)
			return false;
	}
	for (const key of ["max-turns", "max-tool-calls"])
		if (
			input[key] !== undefined &&
			(!Number.isSafeInteger(input[key]) || (input[key] as number) < 1)
		)
			return false;
	const seconds = input["max-execution-seconds"];
	if (seconds !== undefined) {
		if (typeof seconds !== "number") return false;
		const milliseconds = Math.round(seconds * 1000);
		if (
			!Number.isSafeInteger(milliseconds) ||
			seconds < 0.001 ||
			milliseconds < 1 ||
			milliseconds > 2_147_483_647
		)
			return false;
	}
	const limits = input["tool-limits"];
	if (
		limits !== undefined &&
		(!limits ||
			typeof limits !== "object" ||
			Array.isArray(limits) ||
			Object.entries(limits).some(
				([name, limit]) =>
					!name.trim() || !Number.isSafeInteger(limit) || limit < 1,
			))
	)
		return false;
	return true;
}

/**
 * Load agent definitions from directories of markdown files (one agent per
 * .md file). Invalid files are skipped silently — agents are optional sugar
 * on top of the built-ins. Later directories and files override earlier ones
 * (and built-ins) by name.
 */
export async function loadAgentDefinitions(
	dirs: string[],
): Promise<AgentDefinition[]> {
	const byName = new Map<string, AgentDefinition>(
		BUILTIN_AGENTS.map(agent => [
			agent.name,
			{
				...agent,
				...(agent.tools ? { tools: [...agent.tools] } : {}),
				...(agent.toolLimits ? { toolLimits: { ...agent.toolLimits } } : {}),
			},
		]),
	);
	for (const dir of dirs) {
		let entries: string[];
		try {
			entries = await readdir(dir);
		} catch {
			continue;
		}
		for (const entry of entries.sort()) {
			if (!entry.endsWith(".md")) continue;
			try {
				const raw = await readFile(join(dir, entry), "utf8");
				const parsed = parseFrontmatter<Record<string, unknown>>(raw);
				if (!parsed.ok) continue;
				const { frontmatter, body } = parsed.value;
				if (!validFrontmatter(frontmatter)) continue;
				const name =
					typeof frontmatter.name === "string"
						? frontmatter.name.trim()
						: entry.replace(/\.md$/, "");
				const description =
					typeof frontmatter.description === "string"
						? frontmatter.description.trim()
						: "";
				if (!name || !description) continue;
				const tools = Array.isArray(frontmatter.tools)
					? frontmatter.tools.map(value => String(value).trim())
					: typeof frontmatter.tools === "string"
						? frontmatter.tools.split(",").map(t => t.trim())
						: undefined;
				byName.set(name, {
					name,
					description,
					prompt: body.trim() || GENERIC_SUBAGENT_PROMPT,
					tools: tools?.filter(Boolean),
					model:
						typeof frontmatter.model === "string"
							? frontmatter.model.trim()
							: undefined,
					maxIterations:
						typeof frontmatter["max-turns"] === "number"
							? frontmatter["max-turns"]
							: undefined,
					maxExecutionTimeMs:
						typeof frontmatter["max-execution-seconds"] === "number"
							? Math.round(frontmatter["max-execution-seconds"] * 1000)
							: undefined,
					maxToolCalls:
						typeof frontmatter["max-tool-calls"] === "number"
							? frontmatter["max-tool-calls"]
							: undefined,
					toolLimits:
						typeof frontmatter["tool-limits"] === "object" &&
						frontmatter["tool-limits"] !== null
							? (frontmatter["tool-limits"] as Record<string, number>)
							: undefined,
				});
			} catch {
				// Skip unreadable definitions.
			}
		}
	}
	return [...byName.values()];
}
