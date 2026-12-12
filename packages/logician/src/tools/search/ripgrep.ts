import { spawn } from "node:child_process";
import { ensureTool } from "../external-tools.ts";
import { DEFAULT_LIMIT, type SearchToolArgs } from "./arguments.ts";
import { GrepJsonPreview } from "./json-preview.ts";
import type { ContextLine, RawGrepMatch, SearchPage } from "./output.ts";

interface RipgrepSearchOptions {
	query: SearchToolArgs;
	paths: string[];
	ranges: Map<string, [number, number]>;
	signal?: AbortSignal | undefined;
}

/** Owns the rg process, streaming page selection, context and cancellation. */
export async function runRipgrepSearch(
	options: RipgrepSearchOptions,
): Promise<SearchPage> {
	const {
		pattern,
		glob,
		literal,
		context = 0,
		limit = DEFAULT_LIMIT,
		skip = 0,
		ignoreCase = false,
	} = options.query;
	const effectiveIgnoreCase = ignoreCase;
	const hasCrossLine = pattern.includes("\\n");
	const contextValue = context;
	const effectiveLimit = limit;
	const effectiveSkip = skip;
	const argsRg: string[] = [
		"--json",
		"--line-number",
		"--color=never",
		"--hidden",
		"--engine=auto",
	];
	if (effectiveIgnoreCase) argsRg.push("--ignore-case");
	if (hasCrossLine) argsRg.push("-U");
	if (literal) argsRg.push("--fixed-strings");
	if (glob) argsRg.push("--glob", glob);
	if (contextValue) argsRg.push("--context", String(contextValue));
	argsRg.push("--", pattern, ...options.paths);

	const rgPath = await ensureTool("rg");
	if (!rgPath) throw new Error("ripgrep (rg) is not installed.");
	return new Promise<SearchPage>((resolve, reject) => {
		if (options.signal?.aborted) {
			reject(new Error("Command aborted"));
			return;
		}
		let settled = false;
		const settle = (value: SearchPage) => {
			if (settled) return;
			settled = true;
			resolve(value);
		};
		const fail = (error: unknown) => {
			if (settled) return;
			settled = true;
			reject(error instanceof Error ? error : new Error(String(error)));
		};
		const child = spawn(rgPath, argsRg, {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let streamError: string | undefined;

		let aborted = false;
		let killedDueToLimit = false;
		const onAbort = () => {
			aborted = true;
			if (!child.killed) child.kill();
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		let stderr = "";
		let matchCount = 0;
		let collectedCount = 0;
		let matchLimitReached = false;
		const matches: RawGrepMatch[] = [];
		const recent = new Map<string, ContextLine[]>();
		const active = new Map<string, RawGrepMatch[]>();
		const stopAtLimit = () => {
			killedDueToLimit = true;
			if (!child.killed) child.kill();
		};

		const consumeRecord = (line: string) => {
			if (killedDueToLimit || aborted || !line.trim()) return;
			let event: {
				type?: string;
				data?: {
					path?: { text?: string };
					line_number?: number;
					lines?: { text?: string; bytes?: string };
				};
			};
			try {
				event = JSON.parse(line);
			} catch {
				throw new Error("Invalid ripgrep JSON record");
			}
			const filePath = event.data?.path?.text;
			if (!filePath) return;
			if (event.type === "end") {
				recent.delete(filePath);
				active.delete(filePath);
				if (matchLimitReached && matches.at(-1)?.filePath === filePath)
					stopAtLimit();
				return;
			}
			if (
				(event.type !== "match" && event.type !== "context") ||
				typeof event.data?.line_number !== "number"
			)
				return;
			const number = event.data.line_number;
			const row = {
				lineNumber: number,
				line:
					event.data.lines?.text ??
					(event.data.lines?.bytes
						? Buffer.from(event.data.lines.bytes, "base64").toString("utf8")
						: ""),
			};
			const previous = (recent.get(filePath) ?? []).filter(
				item => item.lineNumber >= number - contextValue,
			);
			const waiting = (active.get(filePath) ?? []).filter(
				match => number <= match.lineNumber + contextValue,
			);
			for (const match of waiting)
				if (number > match.lineNumber) match.contextAfter?.push(row);
			active.set(filePath, waiting);
			if (event.type === "match" && !matchLimitReached) {
				const range = options.ranges.get(filePath);
				if (!range || (number >= range[0] && number <= range[1])) {
					matchCount++;
					if (matchCount > effectiveSkip) {
						const match: RawGrepMatch = {
							filePath,
							lineNumber: number,
							line: row.line,
							contextBefore: [...previous],
							contextAfter: [],
						};
						matches.push(match);
						waiting.push(match);
						collectedCount++;
						if (collectedCount >= effectiveLimit) matchLimitReached = true;
					}
				}
			}
			if (contextValue) {
				previous.push(row);
				recent.set(filePath, previous);
			}
			const last = matches.at(-1);
			if (
				matchLimitReached &&
				last &&
				last.filePath === filePath &&
				number >= last.lineNumber + contextValue
			)
				stopAtLimit();
		};
		const preview = new GrepJsonPreview(json => {
			consumeRecord(json);
			return !killedDueToLimit && !aborted;
		});
		const failStream = (error: unknown) => {
			streamError ??= error instanceof Error ? error.message : String(error);
			preview.stop();
			if (!child.killed) child.kill();
		};
		child.stdout.on("data", (chunk: Buffer) => {
			if (aborted || killedDueToLimit || streamError) return;
			try {
				preview.write(chunk);
			} catch (error) {
				failStream(error);
			}
		});
		child.stdout.on("error", failStream);

		child.stderr?.on("data", chunk => {
			if (stderr.length < 65536)
				stderr += chunk.toString().slice(0, 65536 - stderr.length);
		});

		child.on("close", code => {
			options.signal?.removeEventListener("abort", onAbort);
			try {
				if (aborted || killedDueToLimit) preview.stop();
				else preview.finish();
			} catch (error) {
				failStream(error);
			}
			if (aborted || options.signal?.aborted) {
				fail("Command aborted");
				return;
			}

			if (streamError) {
				fail(`Unable to decode ripgrep output: ${streamError}`);
				return;
			}
			if (!killedDueToLimit && code !== 0 && code !== 1) {
				const message = stderr.trim() || `ripgrep exited with code ${code}`;
				fail(message);
				return;
			}

			settle({
				matches,
				limitReached: matchLimitReached,
				skipped: Math.min(effectiveSkip, matchCount),
			});
		});

		child.on("error", error => {
			options.signal?.removeEventListener("abort", onAbort);
			preview.stop();
			fail(`Failed to run ripgrep (rg): ${error.message}`);
		});
	});
}
