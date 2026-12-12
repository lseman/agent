// ── read_skill tool ───────────────────────────────────────────────────────────
// Loads a named skill's full instructions on demand. The system prompt only
// advertises a compact catalog (name + description); the model calls this tool
// to pull the full SKILL.md body when it decides to use a skill.

import type { Tool } from "../../engine/index.ts";
import {
	findSkillByName,
	formatSkillInvocation,
	type Skill,
	skillLookupKeys,
} from "./loader.ts";

/**
 * Build a read_skill tool from a fixed list or a live catalog accessor. Live
 * accessors keep registered tools current when discovery replaces its list. Returns null when there
 * are no skills so the caller can skip registering it.
 */
export function createReadSkillTool(
	source: Skill[] | (() => Skill[]),
): Tool | null {
	const getSkills = typeof source === "function" ? source : () => source;
	if (!getSkills().length) return null;
	let indexedSkills: Skill[] | undefined;
	const byName = new Map<string, Skill>();

	return {
		name: "read_skill",
		readOnly: true,
		executionMode: "parallel",
		description:
			"Load a skill's full instructions by name. Call this when a skill from " +
			"the <available-skills> catalog applies to the task, then follow the " +
			"returned instructions.",
		parameters: {
			type: "object",
			properties: {
				name: {
					type: "string",
					description: "The skill name, exactly as listed in the catalog.",
				},
			},
			required: ["name"],
		},
		prepareArguments: (raw): Record<string, unknown> => {
			if (typeof raw === "string") return { name: raw };
			if (!raw || typeof raw !== "object") return {};
			return raw as Record<string, unknown>;
		},
		execute: async args => {
			const skills = getSkills();
			if (skills !== indexedSkills) {
				byName.clear();
				for (const skill of skills)
					for (const key of skillLookupKeys(skill)) byName.set(key, skill);
				indexedSkills = skills;
			}
			const name = typeof args.name === "string" ? args.name : "";
			const skill = byName.get(name) ?? findSkillByName(skills, name);
			if (!skill) {
				const available = skills.map(s => s.name).join(", ") || "(none)";
				return `Error: Unknown skill "${name}". The skill name must be an exact match from the available list. Do not guess or infer alternative names. Available: ${available}`;
			}
			return formatSkillInvocation(skill);
		},
	};
}
