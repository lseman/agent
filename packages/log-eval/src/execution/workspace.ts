import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	type Stats,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import type { EvalTask, WorkspaceSnapshot } from "../contracts/types.ts";

// Infrastructure invisible to measurement: VCS metadata, agent state, installed
// dependencies, and the code-graph database written by the built-in graphician
// tool. The graphician db is tool infrastructure created when the agent invokes
// that tool — not agent task work — so scope graders and changed-file metrics
// must not count it (a live run failed a diff_scope grader on exactly this).
const EXCLUDED = new Set([
	".git",
	".logician",
	"node_modules",
	"graphician.db",
]);

function entries(
	root: string,
	visit: (relative: string, file: string, stat: Stats) => void,
): void {
	const walk = (directory: string) => {
		for (const name of readdirSync(directory).sort()) {
			if (EXCLUDED.has(name)) continue;
			const file = path.join(directory, name);
			const stat = lstatSync(file);
			if (stat.isDirectory()) walk(file);
			else
				visit(path.relative(root, file).split(path.sep).join("/"), file, stat);
		}
	};
	walk(root);
}

export function fixtureDigest(root: string): string {
	const hash = createHash("sha256");
	entries(root, (relative, file, stat) => {
		hash.update(relative);
		hash.update("\0");
		if (!stat.isSymbolicLink() && !stat.isFile())
			throw new Error(`Unsupported fixture entry: ${relative}`);
		hash.update(
			stat.isSymbolicLink() ? `link:${readlinkSync(file)}` : readFileSync(file),
		);
		hash.update("\0");
	});
	return hash.digest("hex");
}

/** A host-owned baseline detects untracked, ignored, committed, and mode changes. */
export function snapshotWorkspace(root: string): WorkspaceSnapshot {
	const files: WorkspaceSnapshot = Object.create(null);
	entries(root, (relative, file, stat) => {
		const link = stat.isSymbolicLink();
		files[relative] = {
			kind: link ? "symlink" : stat.isFile() ? "file" : "other",
			mode: stat.mode & 0o777,
			sha256: createHash("sha256")
				.update(
					link
						? readlinkSync(file)
						: stat.isFile()
							? readFileSync(file)
							: `special:${stat.mode}:${stat.rdev}`,
				)
				.digest("hex"),
		};
	});
	return files;
}

export function changedPaths(
	before: WorkspaceSnapshot,
	after: WorkspaceSnapshot,
): string[] {
	return [...new Set([...Object.keys(before), ...Object.keys(after)])]
		.filter(
			file => JSON.stringify(before[file]) !== JSON.stringify(after[file]),
		)
		.sort();
}

export function prepareTrialWorkspace(
	task: EvalTask,
	workRoot: string,
	trialId: string,
): string {
	for (const [label, value] of [
		["task id", task.id],
		["trial id", trialId],
	])
		if (!value || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(value))
			throw new Error(`Invalid ${label}`);
	const source = path.resolve(task.fixture.repository);
	const root = path.resolve(workRoot);
	if (root === source || root.startsWith(`${source}${path.sep}`))
		throw new Error("Evaluation work root must be outside the fixture source");
	mkdirSync(root, { recursive: true });
	const realRoot = realpathSync(root);
	const realSource = realpathSync(source);
	if (
		realRoot === realSource ||
		realRoot.startsWith(`${realSource}${path.sep}`)
	)
		throw new Error("Evaluation work root must be outside the fixture source");
	let sourceRevision: string | undefined;
	const workspace = mkdtempSync(path.join(root, `${task.id}-${trialId}-`));
	if (task.fixture.revision.startsWith("sha256:")) {
		if (`sha256:${fixtureDigest(source)}` !== task.fixture.revision)
			throw new Error(`fixture digest mismatch for ${task.id}`);
		cpSync(source, workspace, {
			recursive: true,
			filter: file => file === source || !EXCLUDED.has(path.basename(file)),
		});
	} else {
		const revision = execFileSync(
			"git",
			["rev-parse", "--verify", `${task.fixture.revision}^{commit}`],
			{ cwd: source, encoding: "utf8" },
		).trim();
		sourceRevision = revision;
		const archive = execFileSync("git", ["archive", "--format=tar", revision], {
			cwd: source,
			maxBuffer: 256 * 1024 * 1024,
		});
		execFileSync("tar", ["-xf", "-"], { cwd: workspace, input: archive });
	}
	execFileSync("git", ["init", "-q"], { cwd: workspace });
	execFileSync("git", ["add", "."], { cwd: workspace });
	execFileSync(
		"git",
		[
			"-c",
			"user.name=Logician Eval",
			"-c",
			"user.email=eval@localhost",
			"commit",
			"--allow-empty",
			"-qm",
			"fixture baseline",
		],
		{ cwd: workspace },
	);
	writeFileSync(
		path.join(workspace, ".git", "logician-eval-fixture.json"),
		JSON.stringify({ sourceRevision, digest: fixtureDigest(workspace) }),
	);
	// Runtime-owned artifacts are not submitted code. The independent snapshot,
	// rather than mutable Git ignore rules, defines grading exclusions.
	writeFileSync(
		path.join(workspace, ".git", "info", "exclude"),
		".logician/\nnode_modules/\n",
	);
	return workspace;
}
