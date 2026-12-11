import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { validateTask } from "../contracts/schema.ts";
import type { EvalTask } from "../contracts/types.ts";
import { grade } from "../execution/graders.ts";
import { runProcess } from "../execution/process.ts";
import {
	fixtureDigest,
	prepareTrialWorkspace,
	replayTrial,
	runTrial,
} from "../execution/runner.ts";

function fixture() {
	const root = mkdtempSync(path.join(tmpdir(), "logician-eval-integrity-"));
	const source = path.join(root, "fixture");
	mkdirSync(source);
	writeFileSync(path.join(source, "allowed.txt"), "before\n");
	const task: EvalTask = {
		schemaVersion: 1,
		id: "integrity",
		title: "Integrity",
		kind: "bugfix",
		prompt: "fix",
		fixture: {
			repository: source,
			revision: `sha256:${fixtureDigest(source)}`,
		},
		agent: {
			command: process.execPath,
			args: [
				"-e",
				'console.log(JSON.stringify({type:"metadata",meta:{status:"completed"}}))',
			],
		},
		graders: [
			{
				id: "scope",
				type: "diff_scope",
				baseRef: "HEAD",
				allowedPaths: ["allowed.txt"],
				maxChangedFiles: 1,
			},
		],
	};
	return {
		root,
		source,
		task,
		clean: () => rmSync(root, { recursive: true, force: true }),
	};
}

test("manifest deadlines share the process timer range for agents, graders, and limits", () => {
	const f = fixture();
	try {
		for (const timeoutMs of [0, -1, 0.5, NaN, Infinity, 2_147_483_648]) {
			for (const task of [
				{ ...f.task, agent: { ...f.task.agent, timeoutMs } },
				{ ...f.task, limits: { wallTimeMs: timeoutMs } },
				{
					...f.task,
					graders: [
						{ id: "check", type: "command", command: "true", timeoutMs },
					],
				},
			])
				expect(() => validateTask(task)).toThrow(
					"integer from 1 to 2147483647 ms",
				);
		}
		for (const timeoutMs of [1, 2_147_483_647])
			expect(() =>
				validateTask({
					...f.task,
					agent: { ...f.task.agent, timeoutMs },
					limits: { wallTimeMs: timeoutMs },
					graders: [
						{ id: "check", type: "command", command: "true", timeoutMs },
					],
				}),
			).not.toThrow();
	} finally {
		f.clean();
	}
});

test("workspace provisioning never reuses/deletes a previous trial or mutates its source", () => {
	const f = fixture();
	try {
		const work = path.join(f.root, "work");
		mkdirSync(path.join(work, "integrity-1"), { recursive: true });
		writeFileSync(path.join(work, "integrity-1", "user-data"), "keep");
		const first = prepareTrialWorkspace(f.task, work, "1");
		writeFileSync(path.join(first, "allowed.txt"), "changed");
		const second = prepareTrialWorkspace(f.task, work, "1");
		expect(first).not.toBe(second);
		expect(readFileSync(path.join(second, "allowed.txt"), "utf8")).toBe(
			"before\n",
		);
		expect(readFileSync(path.join(f.source, "allowed.txt"), "utf8")).toBe(
			"before\n",
		);
		expect(
			readFileSync(path.join(work, "integrity-1", "user-data"), "utf8"),
		).toBe("keep");
		expect(() =>
			prepareTrialWorkspace({ ...f.task, id: "../escape" }, work, "1"),
		).toThrow("Invalid");
		expect(() => prepareTrialWorkspace(f.task, f.source, "1")).toThrow(
			"outside",
		);
	} finally {
		f.clean();
	}
});

test("host-owned scope evidence catches ignored and committed changes and survives replay", async () => {
	const f = fixture();
	try {
		const workspace = prepareTrialWorkspace(
			f.task,
			path.join(f.root, "work"),
			"1",
		);
		const script = `const fs=require("node:fs"),cp=require("node:child_process");
 fs.writeFileSync("forbidden.txt","unexpected");fs.appendFileSync(".git/info/exclude","forbidden.txt\\n");
 cp.execFileSync("git",["add","-f","forbidden.txt"]);
 cp.execFileSync("git",["-c","user.name=Agent","-c","user.email=agent@localhost","commit","-qm","agent commit"]);
 console.log(JSON.stringify({type:"metadata",meta:{status:"completed"}}));`;
		const task = {
			...f.task,
			agent: { command: process.execPath, args: ["-e", script] },
		};
		const trial = await runTrial(task, workspace, {
			artifactDirectory: path.join(f.root, "artifacts"),
		});
		expect(trial.agentDeclaredComplete).toBe(true);
		expect(trial.environmentGradedPass).toBe(false);
		expect(trial.metrics.changedFiles).toBe(1);
		expect(trial.graders[0]?.evidence).toContain("forbidden.txt");
		if (!trial.provenance || !trial.trajectoryPath)
			throw new Error("Missing replay evidence");
		const replay = await replayTrial(
			task,
			workspace,
			readFileSync(trial.trajectoryPath, "utf8"),
			{ baseline: trial.provenance.workspaceBefore },
		);
		expect(replay.environmentGradedPass).toBe(false);
	} finally {
		f.clean();
	}
});

test("full stdout/stderr artifacts remain separate while in-memory retention is bounded", async () => {
	const f = fixture();
	try {
		const workspace = prepareTrialWorkspace(
			f.task,
			path.join(f.root, "work"),
			"1",
		);
		const script =
			'console.log(JSON.stringify({type:"start",id:"first-record"}));console.log("x".repeat(250000));console.log(JSON.stringify({type:"metadata",meta:{status:"completed",tool_calls:4}}));console.error("diagnostic-tail");';
		const trial = await runTrial(
			{ ...f.task, agent: { command: process.execPath, args: ["-e", script] } },
			workspace,
			{ artifactDirectory: path.join(f.root, "artifacts") },
		);
		expect(trial.agentDeclaredComplete).toBe(true);
		expect(trial.metrics.toolCalls).toBe(4);
		if (!trial.trajectoryPath || !trial.stderrPath)
			throw new Error("Missing full artifacts");
		const full = readFileSync(trial.trajectoryPath, "utf8");
		expect(full.length).toBeGreaterThan(250000);
		expect(full).toContain("first-record");
		expect(full).not.toContain("diagnostic-tail");
		expect(readFileSync(trial.stderrPath, "utf8")).toContain("diagnostic-tail");
		expect(trial.agentOutput?.length ?? Infinity).toBeLessThanOrEqual(200000);
	} finally {
		f.clean();
	}
});

test("file graders cannot read through an escaping symlink or accept a dangling link as absent", async () => {
	if (process.platform === "win32") return;
	const f = fixture();
	try {
		const workspace = path.join(f.root, "work");
		mkdirSync(workspace);
		writeFileSync(path.join(f.root, "outside.txt"), "secret evidence");
		symlinkSync("../outside.txt", path.join(workspace, "result.txt"));
		expect(
			(
				await grade(
					{
						id: "escape",
						type: "file_contains",
						path: "result.txt",
						pattern: "secret",
					},
					workspace,
				)
			).passed,
		).toBe(false);
		symlinkSync("missing", path.join(workspace, "dangling"));
		expect(
			(
				await grade(
					{ id: "dangling", type: "file_absent", path: "dangling" },
					workspace,
				)
			).passed,
		).toBe(false);
	} finally {
		f.clean();
	}
});

test("Git fixtures use their recorded tree while preserving dirty source edits", async () => {
	const f = fixture();
	try {
		execFileSync("git", ["init", "-q"], { cwd: f.source });
		execFileSync("git", ["add", "."], { cwd: f.source });
		execFileSync(
			"git",
			[
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@localhost",
				"commit",
				"-qm",
				"fixture",
			],
			{ cwd: f.source },
		);
		const revision = execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: f.source,
			encoding: "utf8",
		}).trim();
		writeFileSync(path.join(f.source, "allowed.txt"), "dirty user edit");
		writeFileSync(path.join(f.source, "untracked.txt"), "keep");
		const task = { ...f.task, fixture: { repository: f.source, revision } };
		const workspace = prepareTrialWorkspace(
			task,
			path.join(f.root, "work"),
			"1",
		);
		expect(readFileSync(path.join(workspace, "allowed.txt"), "utf8")).toBe(
			"before\n",
		);
		expect(existsSync(path.join(workspace, "untracked.txt"))).toBe(false);
		expect((await runTrial(task, workspace)).environmentGradedPass).toBe(true);
		expect(readFileSync(path.join(f.source, "allowed.txt"), "utf8")).toBe(
			"dirty user edit",
		);
	} finally {
		f.clean();
	}
});

test("CLI isolates trials by default and does not overwrite JSON with its Markdown projection", async () => {
	const f = fixture();
	try {
		const corpus = path.join(f.root, "corpus.json");
		const task = {
			...f.task,
			fixture: { ...f.task.fixture, repository: "fixture" },
			agent: {
				command: process.execPath,
				args: [
					"-e",
					'require("node:fs").writeFileSync("allowed.txt","after");',
				],
			},
			graders: [
				...f.task.graders,
				{
					id: "result",
					type: "file_contains",
					path: "allowed.txt",
					pattern: "after",
				},
			],
		};
		writeFileSync(
			corpus,
			JSON.stringify({ schemaVersion: 1, name: "isolation", tasks: [task] }),
		);
		const output = path.join(f.root, "report");
		const result = await runProcess(
			process.execPath,
			[
				path.resolve(import.meta.dirname, "../cli.ts"),
				"run",
				corpus,
				"--trials",
				"2",
				"--output",
				output,
			],
			{ cwd: f.root, timeoutMs: 10000 },
		);
		expect(result.exitCode).toBe(0);
		const report = JSON.parse(readFileSync(output, "utf8"));
		expect(report.summary.passed).toBe(2);
		expect(report.trials[0].workspace).not.toBe(report.trials[1].workspace);
		expect(readFileSync(path.join(f.source, "allowed.txt"), "utf8")).toBe(
			"before\n",
		);
		expect(readFileSync(`${output}.md`, "utf8")).toContain("evaluation");
		for (const trial of report.trials)
			rmSync(trial.workspace, { recursive: true, force: true });
	} finally {
		f.clean();
	}
});

test("task validation rejects unsafe identities, malformed commands, and unenforced limits", () => {
	const f = fixture();
	try {
		for (const change of [
			{ id: "../escape" },
			{ agent: { command: "bun", args: [42] } },
			{ agent: { command: "bun", timeoutMs: -1 } },
			{ limits: { maxCostUsd: 1 } },
			{ limits: { wallTimeMs: NaN } },
			{ graders: [...f.task.graders, ...f.task.graders] },
		])
			expect(() => validateTask({ ...f.task, ...change })).toThrow();
	} finally {
		f.clean();
	}
});

test("grader-generated files are not attributed to the agent's changed scope", async () => {
	const f = fixture();
	try {
		const workspace = prepareTrialWorkspace(
			f.task,
			path.join(f.root, "work"),
			"1",
		);
		const task = {
			...f.task,
			graders: [
				{
					id: "build",
					type: "command" as const,
					command: process.execPath,
					args: [
						"-e",
						'require("node:fs").writeFileSync("grader-output.txt","built");',
					],
				},
				...f.task.graders,
			],
		};
		const result = await runTrial(task, workspace);
		expect(result.environmentGradedPass).toBe(true);
		expect(result.metrics.changedFiles).toBe(0);
	} finally {
		f.clean();
	}
});

test("tool infrastructure artifacts are invisible to scope measurement", async () => {
	const f = fixture();
	try {
		const workspace = prepareTrialWorkspace(
			f.task,
			path.join(f.root, "work"),
			"1",
		);
		// The built-in graphician tool writes its code-graph database into the
		// workspace cwd when the agent invokes it. That file is tool
		// infrastructure, not agent task work: a live run failed a diff_scope
		// grader on exactly this artifact ("unexpected: graphician.db").
		const script = `const fs=require("node:fs");
 fs.writeFileSync("graphician.db","sqlite infrastructure");
 fs.appendFileSync("allowed.txt","after\\n");
 console.log(JSON.stringify({type:"metadata",meta:{status:"completed"}}));`;
		const task = {
			...f.task,
			agent: { command: process.execPath, args: ["-e", script] },
		};
		const result = await runTrial(task, workspace);
		expect(result.environmentGradedPass).toBe(true);
		expect(result.metrics.changedFiles).toBe(1);
		expect(result.graders[0]?.evidence ?? "").not.toContain("graphician.db");
	} finally {
		f.clean();
	}
});

test("special files cannot block snapshot capture or file-content graders", async () => {
	if (process.platform === "win32") return;
	const f = fixture();
	try {
		const workspace = prepareTrialWorkspace(
			f.task,
			path.join(f.root, "work"),
			"1",
		);
		const task = {
			...f.task,
			agent: {
				command: process.execPath,
				args: [
					"-e",
					'require("node:child_process").execFileSync("mkfifo",["pipe"]);',
				],
			},
			graders: [
				{
					id: "file",
					type: "file_contains" as const,
					path: "pipe",
					pattern: "anything",
				},
				...f.task.graders,
			],
		};
		const result = await runTrial(task, workspace);
		expect(result.environmentGradedPass).toBe(false);
		expect(result.graders[0]?.summary).toContain("regular file");
	} finally {
		f.clean();
	}
});
