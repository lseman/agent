// ── System prompt composer ──────────────────────────────────────────────────────
// Assembles modular prompt files with include/exclude support.
//
// Usage:
//   const prompt = composer()
//     .include("identity", "engineering")
//     .exclude("05-tool-policy")  // exclude by full ID
//     .assemble();
//
// Default: all modules included in numeric order.

import { getModule, PROMPT_MODULES } from "./registry.ts";

export interface ComposerOptions {
	/** Module IDs to include (default: all). Empty = include all. */
	include?: string[];
	/** Module IDs to exclude. */
	exclude?: string[];
	/** Module IDs to include at a specific position (index, id). */
	insert?: Array<{ at: number; id: string }>;
}

export class PromptComposer {
	private include: string[] = [];
	private exclude: string[] = [];
	private insertions: Array<{ at: number; id: string }> = [];

	constructor(options: ComposerOptions = {}) {
		this.include = options.include ?? [];
		this.exclude = options.exclude ?? [];
		this.insertions = options.insert ?? [];
	}

	/** Include specific modules by ID. */
	includeModules(ids: string[]): PromptComposer {
		this.include.push(...ids);
		return this;
	}

	/** Exclude specific modules by ID. */
	excludeModules(ids: string[]): PromptComposer {
		this.exclude.push(...ids);
		return this;
	}

	/** Insert a module at a specific position. */
	insertAt(index: number, id: string): PromptComposer {
		this.insertions.push({ at: index, id });
		return this;
	}

	/** Assemble the prompt from selected modules. */
	assemble(): string {
		const allIds = Object.keys(PROMPT_MODULES);

		// If include is specified, use only those; otherwise use all.
		const selected =
			this.include.length > 0
				? this.include.filter(id => !this.exclude.includes(id))
				: allIds.filter(id => !this.exclude.includes(id));

		// Insert modules at specific positions.
		const result: string[] = [];
		for (let i = 0; i < selected.length; i++) {
			result.push(PROMPT_MODULES[selected[i]].trimEnd());
			// Check if any insertions belong at this position.
			const inserts = this.insertions.filter(ins => ins.at === i);
			for (const ins of inserts) {
				const mod = getModule(ins.id);
				if (mod) result.push(mod.trimEnd());
			}
		}

		return result.join("\n\n");
	}

	/**
	 * Assemble with template substitution.
	 * Replaces known {placeholder} patterns once, preserving values literally.
	 */
	assembleWithTemplate(replacements: Record<string, string>): string {
		return this.assemble().replace(
			/\{([^{}]+)\}/g,
			(placeholder, key: string) =>
				Object.hasOwn(replacements, key) ? replacements[key] : placeholder,
		);
	}
}

/**
 * Create a new composer instance.
 */
export function composer(options?: ComposerOptions): PromptComposer {
	return new PromptComposer(options);
}

/**
 * Assemble all modules (shorthand for composer().assemble()).
 */
export function assembleAll(): string {
	return composer().assemble();
}
