export const grepSchema = {
	type: "object",
	properties: {
		pattern: { type: "string", description: "Search pattern (regex)" },
		path: {
			type: "string",
			description:
				"File, directory, internal URL, or semicolon-separated paths (default: current directory). Use file:START-END to select lines before pagination.",
		},
		glob: {
			type: "string",
			description:
				"Filter files by glob pattern, e.g. '*.ts' or '**/*.spec.ts'",
		},
		ignoreCase: {
			type: "boolean",
			description: "Case-insensitive search (default: false)",
		},
		literal: {
			type: "boolean",
			description:
				"Treat pattern as literal string instead of regex (default: false)",
		},
		context: {
			type: "integer",
			minimum: 0,
			maximum: 20,
			description: "Lines before and after each match, 0–20 (default: 0)",
		},
		limit: {
			type: "integer",
			minimum: 1,
			maximum: 1000,
			description: "Maximum matching lines, 1–1000 (default: 100).",
		},
		skip: {
			type: "integer",
			minimum: 0,
			maximum: 4294967295,
			description:
				"Skip the first N matches before returning results (default: 0)",
		},
		case: {
			type: "boolean",
			description:
				"Case-sensitive search (default: true). Setting to false is equivalent to ignoreCase: true.",
		},
	},
	required: ["pattern"],
} as const;

export type SearchToolArgs = {
	pattern: string;
	path?: string;
	glob?: string;
	ignoreCase?: boolean;
	case?: boolean;
	literal?: boolean;
	context?: number;
	limit?: number;
	skip?: number;
};

export const DEFAULT_LIMIT = 100;

export function prepareArguments(raw: unknown): Record<string, unknown> {
	if (typeof raw === "string") return { pattern: raw };
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const args = raw as Record<string, unknown>;
	return {
		pattern: args.pattern,
		path: args.path,
		glob: args.glob,
		case: args.case,
		ignoreCase: args.ignoreCase,
		literal: args.literal,
		context: args.context ?? 0,
		limit: args.limit ?? DEFAULT_LIMIT,
		skip: args.skip ?? 0,
	};
}

/** Validate once before paths or resource resolvers perform work. */
export function parseSearchArguments(raw: unknown): SearchToolArgs {
	const args = prepareArguments(raw);
	if (typeof args.pattern !== "string" || !args.pattern)
		throw new Error("pattern must be a nonempty string");
	for (const key of ["path", "glob"])
		if (args[key] !== undefined && typeof args[key] !== "string")
			throw new Error(`${key} must be a string`);
	for (const key of ["case", "ignoreCase", "literal"])
		if (args[key] !== undefined && typeof args[key] !== "boolean")
			throw new Error(`${key} must be a boolean`);
	for (const [key, minimum, maximum, fallback] of [
		["context", 0, 20, 0],
		["limit", 1, 1000, DEFAULT_LIMIT],
		["skip", 0, 4294967295, 0],
	] as const) {
		const value = args[key] ?? fallback;
		if (
			typeof value !== "number" ||
			!Number.isSafeInteger(value) ||
			value < minimum ||
			value > maximum
		)
			throw new Error(
				`${key} must be an integer from ${minimum} to ${maximum}`,
			);
		args[key] = value;
	}
	return args as SearchToolArgs;
}
