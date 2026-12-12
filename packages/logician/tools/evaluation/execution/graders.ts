import {
	existsSync,
	lstatSync,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import path from "node:path";
import type {
	GraderResult,
	GraderSpec,
	WorkspaceSnapshot,
} from "../contracts/types.ts";
import { runProcess } from "./process.ts";
import { changedPaths, snapshotWorkspace } from "./workspace.ts";

function inside(workspace: string, candidate: string): string {
	const root = path.resolve(workspace);
	const resolved = path.resolve(root, candidate);
	if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`))
		throw new Error(`grader path escapes workspace: ${candidate}`);
	let parent = resolved;
	while (!existsSync(parent) && parent !== path.dirname(parent))
		parent = path.dirname(parent);
	const realRoot = realpathSync(root);
	const real = realpathSync(parent);
	if (real !== realRoot && !real.startsWith(`${realRoot}${path.sep}`))
		throw new Error(
			`grader path escapes workspace through symlink: ${candidate}`,
		);
	return resolved;
}

function pathAllowed(file: string, prefixes: string[]): boolean {
	return prefixes.some(
		prefix => file === prefix || file.startsWith(`${prefix}/`),
	);
}

export async function grade(
	spec: GraderSpec,
	workspace: string,
	context?: {
		baseline: WorkspaceSnapshot;
		after?: WorkspaceSnapshot;
		env?: NodeJS.ProcessEnv;
	},
): Promise<GraderResult> {
	const started = performance.now();
	try {
		if (spec.type === "command") {
			const result = await runProcess(spec.command, spec.args ?? [], {
				cwd: workspace,
				timeoutMs: spec.timeoutMs ?? 120_000,
				...(context?.env ? { env: context.env } : {}),
			});
			return {
				id: spec.id,
				type: spec.type,
				passed: result.exitCode === 0 && !result.timedOut,
				durationMs: result.durationMs,
				summary: result.timedOut
					? "command timed out"
					: `exit ${result.exitCode}`,
				evidence: `${result.stdout}${result.stderr}`.trim().slice(-4000),
			};
		}
		if (spec.type === "file_contains") {
			const file = inside(workspace, spec.path);
			if (existsSync(file) && !statSync(file).isFile())
				throw new Error(`Grader expects a regular file: ${spec.path}`);
			const content = existsSync(file) ? readFileSync(file, "utf8") : "";
			const passed = content.includes(spec.pattern);
			return {
				id: spec.id,
				type: spec.type,
				passed,
				durationMs: Math.round(performance.now() - started),
				summary: passed ? "pattern found" : "pattern not found",
				evidence: spec.path,
			};
		}
		if (spec.type === "file_absent") {
			const file = inside(workspace, spec.path);
			let passed = false;
			try {
				lstatSync(file);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") passed = true;
				else throw error;
			}
			return {
				id: spec.id,
				type: spec.type,
				passed,
				durationMs: Math.round(performance.now() - started),
				summary: passed ? "file absent" : "unexpected file exists",
				evidence: spec.path,
			};
		}
		let files: string[];
		if (context && spec.baseRef === "HEAD")
			files = changedPaths(
				context.baseline,
				context.after ?? snapshotWorkspace(workspace),
			);
		else {
			const diff = await runProcess(
				"git",
				["diff", "--name-only", "--no-renames", "-z", spec.baseRef, "--"],
				{ cwd: workspace, timeoutMs: 30000 },
			);
			const untracked = await runProcess(
				"git",
				["ls-files", "--others", "-z"],
				{ cwd: workspace, timeoutMs: 30000 },
			);
			if (diff.exitCode !== 0 || untracked.exitCode !== 0)
				throw new Error("Cannot inspect evaluation scope");
			files = [
				...new Set(
					`${diff.stdout}\0${untracked.stdout}`.split("\0").filter(Boolean),
				),
			].sort();
		}
		const unexpected = files.filter(
			file => !pathAllowed(file, spec.allowedPaths),
		);
		const overLimit =
			spec.maxChangedFiles !== undefined && files.length > spec.maxChangedFiles;
		const passed = unexpected.length === 0 && !overLimit;
		return {
			id: spec.id,
			type: spec.type,
			passed,
			durationMs: Math.round(performance.now() - started),
			summary: passed
				? `${files.length} changed file(s) in scope`
				: "diff escaped allowed scope",
			evidence: unexpected.length
				? `unexpected: ${unexpected.join(", ")}`
				: files.join("\n"),
		};
	} catch (error) {
		return {
			id: spec.id,
			type: spec.type,
			passed: false,
			durationMs: Math.round(performance.now() - started),
			summary: error instanceof Error ? error.message : String(error),
		};
	}
}
