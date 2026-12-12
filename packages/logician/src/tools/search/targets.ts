import { stat } from "node:fs/promises";
import path from "node:path";
import type { ToolContext } from "../../engine/index.ts";
import { extractInternalUrlScheme } from "../../resources/parse.ts";
import type { InternalUrlRouter } from "../../resources/router.ts";
import { resolvePath } from "../../utilities/path-utils.ts";

export interface FileSearchTarget {
	kind: "file";
	path: string;
	isDirectory: boolean;
	size: number;
	label?: string;
	range?: [number, number];
}
export interface ContentSearchTarget {
	kind: "content";
	label: string;
	content: string;
}
export type SearchTarget = FileSearchTarget | ContentSearchTarget;

/** Resolve and validate the complete request before any backend starts searching. */
export async function resolveSearchTargets(
	input: string | undefined,
	context: ToolContext,
	router?: InternalUrlRouter,
): Promise<SearchTarget[]> {
	const targets: SearchTarget[] = [];
	for (const raw of input ? input.split(";") : ["."]) {
		context.signal?.throwIfAborted();
		const name = raw.trim();
		if (!name) continue;
		let file = name;
		let label: string | undefined;
		let range: [number, number] | undefined;
		if (extractInternalUrlScheme(name)) {
			if (!router) throw new Error(`No resource router available for ${name}`);
			const resource = await router.resolve(name, {
				...context,
				pathOnly: true,
			});
			if (resource.sourcePath) {
				file = resource.sourcePath;
				label = name;
			} else {
				const full = resource.isDirectory
					? resource
					: await router.resolve(name, context);
				if (full.isDirectory)
					throw new Error(
						`grep cannot recurse the listing at ${name}; grep a specific resource under it, or read ${name} to list its entries.`,
					);
				targets.push({ kind: "content", label: name, content: full.content });
				continue;
			}
		} else {
			const selector = name.match(/^(.*):(\d+)-(\d+)$/);
			if (selector) {
				file = selector[1] ?? "";
				range = [Number(selector[2]), Number(selector[3])];
			}
		}
		const absolute = resolvePath(context.cwd || ".", file);
		const info = await stat(absolute).catch(() => {
			throw new Error(`Path not found: ${file}`);
		});
		const isDirectory = info.isDirectory();
		if (
			range &&
			(isDirectory ||
				!Number.isSafeInteger(range[0]) ||
				!Number.isSafeInteger(range[1]) ||
				range[0] < 1 ||
				range[1] < range[0])
		)
			throw new Error(
				"Line selectors require a file and an ordered, positive line range.",
			);
		targets.push({
			kind: "file",
			path: absolute,
			isDirectory,
			size: info.size,
			...(label ? { label } : {}),
			...(range ? { range } : {}),
		});
	}
	context.signal?.throwIfAborted();
	if (!targets.length) throw new Error("No valid paths to search.");
	return targets;
}

export function targetLabel(
	target: FileSearchTarget,
	file: string,
	cwd: string,
	multiple: boolean,
): string {
	const relative = target.isDirectory
		? path.relative(target.path, file).replace(/\\/g, "/")
		: "";
	if (target.label)
		return relative
			? `${target.label.replace(/\/$/, "")}/${relative}`
			: target.label;
	return multiple
		? path.relative(cwd, file).replace(/\\/g, "/")
		: relative || path.basename(file);
}
