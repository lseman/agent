import * as fs from "node:fs";
import type { ToolContext, ToolResult } from "../../engine/index.ts";
import { ensureInsideCwd } from "../../utilities/path-utils.ts";
import {
	hasBeenRead,
	isStaleSinceRead,
	refreshAfterWrite,
} from "../../utilities/read-tracker.ts";
import {
	detectArchiveSelector,
	detectSqliteSelector,
} from "../../utilities/selector-path.ts";
import {
	archiveFamilyFromPath,
	writeArchiveMember,
} from "./archive-resource.ts";
import { withFileMutationQueue } from "./mutation-queue.ts";
import {
	deleteSqliteRow,
	insertSqliteRow,
	updateSqliteRow,
} from "./sqlite-resource.ts";

/** Dispatch container selectors; undefined leaves an ordinary path to the caller. */
export function tryWriteStructuredResource(
	filePath: string,
	content: string,
	append: boolean,
	ctx: ToolContext,
): ToolResult | Promise<ToolResult> | undefined {
	const cwd = ctx.cwd ?? process.cwd();

	const archiveMatch = detectArchiveSelector(filePath, cwd, {
		requireExisting: false,
	});
	if (archiveMatch?.selector) {
		if (append)
			return {
				content: "Error: append is not supported for archive members.",
				isError: true,
			};
		return withFileMutationQueue(
			archiveMatch.absolutePath,
			ctx.signal,
			async () => {
				const containerExists = fs.existsSync(archiveMatch.absolutePath);
				if (containerExists) {
					if (!hasBeenRead(archiveMatch.absolutePath)) {
						return {
							content:
								`${archiveMatch.absolutePath} already exists but has not been read. ` +
								"Read it with read before overwriting.",
							isError: true,
						};
					}
					if (isStaleSinceRead(archiveMatch.absolutePath)) {
						return {
							content:
								`${archiveMatch.absolutePath} has been modified since it was last read. ` +
								"Read it again before overwriting.",
							isError: true,
						};
					}
				}
				ensureInsideCwd(
					ctx.cwd,
					archiveMatch.absolutePath,
					ctx.allowedPaths,
					ctx.allowAllPaths,
				);
				const family = archiveFamilyFromPath(archiveMatch.absolutePath);
				if (!family)
					return {
						content: `Error: unsupported archive format for ${archiveMatch.absolutePath}.`,
						isError: true,
					};
				try {
					const { created } = await writeArchiveMember(
						archiveMatch.absolutePath,
						family,
						archiveMatch.selector,
						content,
					);
					refreshAfterWrite(archiveMatch.absolutePath);
					return {
						content: `${created ? "Created" : "Updated"} ${filePath} (${Buffer.byteLength(content, "utf-8")} bytes)`,
						isError: false,
					};
				} catch (error) {
					return {
						content: `Error: ${error instanceof Error ? error.message : String(error)}`,
						isError: true,
					};
				}
			},
		);
	}

	const sqliteMatch = detectSqliteSelector(filePath, cwd, {
		requireExisting: false,
	});
	if (sqliteMatch?.selector) {
		if (append)
			return {
				content: "Error: append is not supported for SQLite rows.",
				isError: true,
			};
		return withFileMutationQueue(
			sqliteMatch.absolutePath,
			ctx.signal,
			async () => {
				ensureInsideCwd(
					ctx.cwd,
					sqliteMatch.absolutePath,
					ctx.allowedPaths,
					ctx.allowAllPaths,
				);
				const [table, rowid] = sqliteMatch.selector.split(":");
				if (!table)
					return {
						content:
							"Error: SQLite writes require a table name, e.g. db.sqlite:table.",
						isError: true,
					};
				const trimmed = content.trim();
				try {
					let resultText: string;
					if (rowid === undefined) {
						resultText = insertSqliteRow(
							sqliteMatch.absolutePath,
							table,
							content,
						);
					} else if (trimmed.length === 0) {
						resultText = deleteSqliteRow(
							sqliteMatch.absolutePath,
							table,
							rowid,
						);
					} else {
						resultText = updateSqliteRow(
							sqliteMatch.absolutePath,
							table,
							rowid,
							content,
						);
					}
					refreshAfterWrite(sqliteMatch.absolutePath);
					return { content: resultText, isError: false };
				} catch (error) {
					return {
						content: `Error: ${error instanceof Error ? error.message : String(error)}`,
						isError: true,
					};
				}
			},
		);
	}
}
