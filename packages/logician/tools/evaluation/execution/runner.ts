import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
	EVAL_SCHEMA_VERSION,
	type EvalTask,
	type EvalTrial,
	type HarnessConfigSnapshot,
} from "../contracts/types.ts";
import { changedPaths, fixtureDigest, snapshotWorkspace } from "./workspace.ts";

export { fixtureDigest, prepareTrialWorkspace } from "./workspace.ts";

import { validateTask } from "../contracts/schema.ts";
import type { WorkspaceSnapshot } from "../contracts/types.ts";
import { grade } from "./graders.ts";
import { runProcess } from "./process.ts";
import { trajectorySummary } from "./trajectory.ts";

/**
 * Resolve the settings file the agent subprocess will actually read:
 * LOGICIAN_CONFIG when set (same env contract and ~ expansion as
 * findLogicianConfig in log-runtime), otherwise the global
 * ~/.logician/settings.json. A missing configured file makes the snapshot
 * read throw, which the caller turns into an empty snapshot.
 */
function resolveSettingsPath(env: NodeJS.ProcessEnv): string {
	const envPath = env.LOGICIAN_CONFIG?.trim();
	if (envPath) {
		return path.resolve(envPath.replace(/^~(?=$|\/)/, env.HOME ?? homedir()));
	}
	return path.join(env.HOME ?? homedir(), ".logician", "settings.json");
}

/**
 * Snapshot the settings the agent subprocess will actually read from disk.
 * Best-effort: the eval runner doesn't control this file, so a missing or
 * unparsable config yields an empty snapshot rather than failing the trial.
 */
function readHarnessConfigSnapshot(
	env: NodeJS.ProcessEnv = process.env,
): HarnessConfigSnapshot {
	try {
		const settingsPath = resolveSettingsPath(env);
		const raw = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<
			string,
			unknown
		>;
		const snapshot: HarnessConfigSnapshot = {};
		if (typeof raw.model === "string") snapshot.model = raw.model;
		if (typeof raw.permissionMode === "string")
			snapshot.permissionMode = raw.permissionMode;
		if (typeof raw.toolExecution === "string")
			snapshot.toolExecution = raw.toolExecution;
		if (typeof raw.maxIterations === "number")
			snapshot.maxIterations = raw.maxIterations;
		if (typeof raw.executionProfile === "string")
			snapshot.executionProfile = raw.executionProfile;
		if (typeof raw.continuationEnabled === "boolean")
			snapshot.continuationEnabled = raw.continuationEnabled;
		if (typeof raw.guardsEnabled === "boolean")
			snapshot.guardsEnabled = raw.guardsEnabled;
		if (typeof raw.duplicateGuardEnabled === "boolean")
			snapshot.duplicateGuardEnabled = raw.duplicateGuardEnabled;
		if (typeof raw.failureGuardEnabled === "boolean")
			snapshot.failureGuardEnabled = raw.failureGuardEnabled;
		if (typeof raw.progressStopEnabled === "boolean")
			snapshot.progressStopEnabled = raw.progressStopEnabled;
		if (raw.compaction && typeof raw.compaction === "object")
			snapshot.compaction = raw.compaction as Record<string, unknown>;
		const mcpServers = raw.mcpServers;
		if (mcpServers && typeof mcpServers === "object")
			snapshot.mcpServerNames = Object.keys(mcpServers);
		return snapshot;
	} catch {
		return {};
	}
}

async function verifyFixture(task: EvalTask, workspace: string): Promise<void> {
	if (task.fixture.revision.startsWith("sha256:")) {
		const actual = fixtureDigest(workspace);
		if (`sha256:${actual}` !== task.fixture.revision)
			throw new Error(`fixture digest mismatch for ${task.id}`);
		return;
	}
	if (task.fixture.revision === "HEAD") return;
	try {
		const provenance = JSON.parse(
			readFileSync(
				path.join(workspace, ".git", "logician-eval-fixture.json"),
				"utf8",
			),
		);
		const expected = await runProcess(
			"git",
			["rev-parse", "--verify", `${task.fixture.revision}^{commit}`],
			{ cwd: path.resolve(task.fixture.repository), timeoutMs: 30000 },
		);
		if (
			expected.exitCode === 0 &&
			provenance.sourceRevision === expected.stdout.trim() &&
			provenance.digest === fixtureDigest(workspace)
		)
			return;
	} catch {
		/* Direct callers may supply an existing checkout instead. */
	}
	const expected = await runProcess(
		"git",
		["rev-parse", "--verify", `${task.fixture.revision}^{commit}`],
		{ cwd: workspace, timeoutMs: 30_000 },
	);
	const actual = await runProcess("git", ["rev-parse", "HEAD"], {
		cwd: workspace,
		timeoutMs: 30_000,
	});
	if (
		expected.exitCode !== 0 ||
		actual.exitCode !== 0 ||
		expected.stdout.trim() !== actual.stdout.trim()
	)
		throw new Error(
			`workspace HEAD does not match pinned revision ${task.fixture.revision}`,
		);
}

function changedFileCount(workspace: string): Promise<number> {
	return runProcess("git", ["status", "--porcelain"], {
		cwd: workspace,
		timeoutMs: 30_000,
	}).then(
		result =>
			result.stdout
				.split("\n")
				.filter(line => line && !line.slice(3).startsWith(".logician/")).length,
	);
}

/** Re-grade a recorded trajectory against the current deterministic graders. */
export async function replayTrial(
	task: EvalTask,
	workspace: string,
	trajectory: string,
	options: { baseline?: WorkspaceSnapshot; after?: WorkspaceSnapshot } = {},
): Promise<EvalTrial> {
	validateTask(task);
	const started = performance.now();
	const after = options.after ?? snapshotWorkspace(workspace);
	const graders = [];
	for (const spec of task.graders) {
		if (
			spec.type === "diff_scope" &&
			spec.baseRef === "HEAD" &&
			!options.baseline
		)
			graders.push({
				id: spec.id,
				type: spec.type,
				passed: false,
				durationMs: 0,
				summary:
					"Replay scope grading requires the recorded workspace baseline",
			});
		else
			graders.push(
				await grade(
					spec,
					workspace,
					options.baseline ? { baseline: options.baseline, after } : undefined,
				),
			);
	}
	return {
		schemaVersion: EVAL_SCHEMA_VERSION,
		mode: "replay",
		taskId: task.id,
		trialId: randomUUID(),
		startedAt: new Date().toISOString(),
		workspace: path.resolve(workspace),
		agentDeclaredComplete: trajectorySummary(trajectory).declaration,
		environmentGradedPass: graders.every(result => result.passed),
		graders,
		metrics: {
			durationMs: Math.round(performance.now() - started),
			exitCode: null,
			timedOut: false,
			changedFiles: options.baseline
				? changedPaths(options.baseline, after).length
				: await changedFileCount(workspace),
			...trajectorySummary(trajectory).metrics,
		},
		agentOutput: trajectory.slice(-200_000),
	};
}

export async function runTrial(
	task: EvalTask,
	workspace: string,
	options: {
		trajectoryPath?: string;
		artifactDirectory?: string;
		env?: NodeJS.ProcessEnv;
	} = {},
): Promise<EvalTrial> {
	validateTask(task);
	await verifyFixture(task, workspace);
	const startedAt = new Date().toISOString();
	const started = performance.now();
	const env = options.env ?? process.env;
	const harnessConfig = readHarnessConfigSnapshot(env);
	const baseline = snapshotWorkspace(workspace);
	const digest = fixtureDigest(workspace);
	const trialId = randomUUID();
	const artifactDirectory = options.artifactDirectory;
	if (artifactDirectory) mkdirSync(artifactDirectory, { recursive: true });
	const trajectoryPath =
		options.trajectoryPath ??
		(artifactDirectory
			? path.join(artifactDirectory, `${task.id}-${trialId}.jsonl`)
			: undefined);
	const stderrPath = artifactDirectory
		? path.join(artifactDirectory, `${task.id}-${trialId}.stderr.log`)
		: undefined;
	const logicianRoot = path.resolve(import.meta.dirname, "../../../../..");
	const expand = (value: string) =>
		value
			.replaceAll("{logicianRoot}", logicianRoot)
			.replaceAll(
				"{logicianEntry}",
				path.join(logicianRoot, "packages/logician/src/cli/index.ts"),
			);
	const agent = await runProcess(
		expand(task.agent.command),
		[...(task.agent.args ?? []).map(expand), task.prompt],
		{
			cwd: workspace,
			timeoutMs: task.limits?.wallTimeMs ?? task.agent.timeoutMs ?? 30 * 60_000,
			env: { ...env, LOGICIAN_EVAL_TASK_ID: task.id },
			...(trajectoryPath ? { stdoutPath: trajectoryPath } : {}),
			...(stderrPath ? { stderrPath } : {}),
		},
	);
	const workspaceAfter = snapshotWorkspace(workspace);
	const graders = [];
	for (const spec of task.graders)
		graders.push(
			await grade(spec, workspace, { baseline, after: workspaceAfter, env }),
		);
	const summary = trajectorySummary(agent.stdout);
	const metrics = summary.metrics;
	const trial: EvalTrial = {
		schemaVersion: EVAL_SCHEMA_VERSION,
		mode: "execution",
		taskId: task.id,
		trialId,
		startedAt,
		workspace: path.resolve(workspace),
		agentDeclaredComplete: summary.declaration,
		environmentGradedPass:
			agent.exitCode === 0 &&
			!agent.timedOut &&
			!agent.captureError &&
			graders.every(result => result.passed),
		graders,
		metrics: {
			durationMs: Math.round(performance.now() - started),
			exitCode: agent.exitCode,
			timedOut: agent.timedOut,
			changedFiles: changedPaths(baseline, workspaceAfter).length,
			...(agent.captureError ? { artifactError: agent.captureError } : {}),
			...metrics,
		},
		// The trajectory's own reported model is ground truth for what actually
		// ran; the settings-file snapshot only fills in what the stream didn't
		// report (e.g. when metadata.model is absent).
		harnessConfig: {
			...harnessConfig,
			...(metrics.model !== undefined ? { model: metrics.model } : {}),
		},
		...(trajectoryPath ? { trajectoryPath } : {}),
		...(stderrPath ? { stderrPath } : {}),
		provenance: {
			fixtureDigest: digest,
			workspaceBefore: baseline,
			workspaceAfter,
			agent: task.agent,
			graderDigest: createHash("sha256")
				.update(JSON.stringify(task.graders))
				.digest("hex"),
		},
		agentOutput: `${agent.stdout}${agent.stderr}`.slice(-200_000),
	};
	return trial;
}

export function writeTrial(file: string, trial: EvalTrial): void {
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(trial, null, 2)}\n`, "utf8");
}
