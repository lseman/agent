import type { ToolContext, ToolResult } from "../../engine/index.ts";
import { DEFAULT_LIMIT, type SearchToolArgs } from "./arguments.ts";
import {
	NATIVE_FILE_BYTES,
	runSinglePathGrep,
	searchInMemoryContent,
} from "./native.ts";
import {
	buildGrepOutput,
	type RawGrepMatch,
	type SearchPage,
} from "./output.ts";
import { runRipgrepSearch } from "./ripgrep.ts";
import {
	type ContentSearchTarget,
	type FileSearchTarget,
	type SearchTarget,
	targetLabel,
} from "./targets.ts";

async function searchFiles(
	targets: FileSearchTarget[],
	query: SearchToolArgs,
	context: ToolContext,
): Promise<SearchPage> {
	const target = targets[0];
	if (
		target &&
		targets.length === 1 &&
		!target.range &&
		(target.isDirectory || target.size <= NATIVE_FILE_BYTES)
	) {
		const page = await runSinglePathGrep({
			pattern: query.pattern,
			searchPath: target.path,
			isDirectory: target.isDirectory,
			glob: query.glob,
			effectiveIgnoreCase: query.ignoreCase ?? false,
			literal: query.literal,
			hasCrossLine: query.pattern.includes("\\n"),
			effectiveLimit: query.limit ?? DEFAULT_LIMIT,
			effectiveSkip: query.skip ?? 0,
			contextValue: query.context ?? 0,
			signal: context.signal,
		});
		if (page !== undefined) return page;
	}
	return runRipgrepSearch({
		query,
		paths: targets.map(target => target.path),
		ranges: new Map(
			targets.flatMap(target =>
				target.range ? [[target.path, target.range] as const] : [],
			),
		),
		signal: context.signal,
	});
}

/** One page budget and one rendering pass across every requested source. */
export async function runGrepSearch(
	targets: SearchTarget[],
	query: SearchToolArgs,
	context: ToolContext,
): Promise<string | ToolResult> {
	const limit = query.limit ?? DEFAULT_LIMIT;
	let skip = query.skip ?? 0;
	const matches: RawGrepMatch[] = [];
	// Keep the existing one-process fast path for distinct filesystem-only paths.
	// Resources and repeated/ranged aliases retain their own identity and order.
	const files = targets.filter(target => target.kind === "file");
	const grouped =
		files.length === targets.length &&
		files.every(target => !target.label) &&
		new Set(files.map(target => target.path)).size === files.length;
	const groups: Array<
		ContentSearchTarget | { kind: "files"; targets: FileSearchTarget[] }
	> = grouped
		? [{ kind: "files", targets: files }]
		: targets.map(target =>
				target.kind === "file" ? { kind: "files", targets: [target] } : target,
			);
	let limitReached = false;
	for (const [index, group] of groups.entries()) {
		context.signal?.throwIfAborted();
		const pageQuery = { ...query, skip, limit: limit - matches.length };
		const page =
			group.kind === "content"
				? await searchInMemoryContent(group.content, group.label, pageQuery)
				: await searchFiles(group.targets, pageQuery, context);
		context.signal?.throwIfAborted();

		skip -= page.skipped;
		for (const match of page.matches) {
			const target = group.kind === "files" ? group.targets[0] : undefined;
			matches.push({
				...match,
				filePath: target
					? targetLabel(
							target,
							match.filePath,
							context.cwd || ".",
							targets.length > 1,
						)
					: match.filePath,
			});
		}
		if (matches.length >= limit) {
			limitReached = page.limitReached || index < groups.length - 1;
			break;
		}
	}
	return buildGrepOutput(matches, limitReached, limit, label => label);
}
