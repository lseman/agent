/// <reference path="./text-imports.d.ts" />
// Static text imports keep prompt modules available in standalone Bun builds.
// Edit the Markdown modules here; there is no generated prompt copy.
import module0 from "./00-conventions.md" with { type: "text" };
import module1 from "./01-identity.md" with { type: "text" };
import module2 from "./02-engineering.md" with { type: "text" };
import module3 from "./03-tools.md" with { type: "text" };
import module4 from "./04-resource-urls.md" with { type: "text" };
import module5 from "./05-tool-policy.md" with { type: "text" };
import module6 from "./06-workflow.md" with { type: "text" };
import module7 from "./07-delivery.md" with { type: "text" };
import module8 from "./08-critical.md" with { type: "text" };

export interface PromptModule {
	id: string;
	content: string;
}

export const PROMPT_MODULES: Record<string, string> = {
	"00-conventions": module0,
	"01-identity": module1,
	"02-engineering": module2,
	"03-tools": module3,
	"04-resource-urls": module4,
	"05-tool-policy": module5,
	"06-workflow": module6,
	"07-delivery": module7,
	"08-critical": module8,
};

/**
 * Get a single module by ID.
 */
export function getModule(id: string): string | undefined {
	return PROMPT_MODULES[id];
}

/**
 * Get all modules in order.
 */
export function getAllModules(): PromptModule[] {
	return Object.entries(PROMPT_MODULES).map(([id, content]) => ({
		id,
		content,
	}));
}
