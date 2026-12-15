import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { estimateTokens } from "../../../src/engine/providers/messages.ts";
import type { EvalTask, EvalTrial } from "../contracts/types.ts";
import {
	fixtureDigest,
	prepareTrialWorkspace,
	runTrial,
} from "../execution/runner.ts";
import { buildReport } from "../reporting/report.ts";
import { startScriptedProvider } from "./provider.ts";
import { smokeRequestErrors } from "./request-contract.ts";
import { SMOKE_SCENARIOS, type SmokeScenario } from "./scenarios.ts";

export async function runHarnessSmoke(
	outputRoot: string,
	scenarios: readonly SmokeScenario[] = SMOKE_SCENARIOS,
) {
	const repository = path.resolve(import.meta.dirname, "../../../../..");
	const results: Array<{
		id: string;
		expectedPass: boolean;
		matched: boolean;
		checks: Record<string, boolean>;
		requestErrors: string[];
		providerCalls: number;
		maxInputCharacters: number;
		estimatedInputTokens: number;
		inputTokensByRequest: number[];
		trial: EvalTrial;
	}> = [];
	for (const scenario of scenarios) {
		const provider = startScriptedProvider(scenario);
		const home = path.join(outputRoot, `${scenario.id}-home`);
		mkdirSync(path.join(home, ".logician"), { recursive: true });
		writeFileSync(
			path.join(home, ".logician", "settings.json"),
			JSON.stringify({
				baseUrl: provider.url,
				model: "scripted-harness",
				permissionMode: "acceptAll",
				maxIterations: scenario.maxIterations ?? 30,
				executionProfile: scenario.executionProfile ?? "minimal",
				continuationEnabled: scenario.truncateFirstResponse === true,
				hooks: false,
				compaction: { enabled: false },
				autoRetryEnabled: false,
				todoEnabled: false,
				inferenceMode: "none",
				thinkingLevel: "off",
				contextWindowTokens: 128000,
				graphicianEnabled: false,
				fffgrepEnabled: false,
				rtkProxyEnabled: false,
				lsp: { enabled: false },
				legroom: { mode: "off" },
			}),
		);
		const source = path.join(
			repository,
			"packages/logician/tools/evaluation/fixtures",
			scenario.fixture,
		);
		const task: EvalTask = {
			schemaVersion: 1,
			id: scenario.id,
			title: scenario.id,
			kind: "bugfix",
			prompt:
				"Repair the fixture and verify its tests. Change only the requested source file.",
			fixture: {
				repository: source,
				revision: `sha256:${fixtureDigest(source)}`,
			},
			agent: {
				command: process.execPath,
				args: ["run", "{logicianEntry}", "exec", "--jsonl"],
				timeoutMs: 15000,
			},
			graders: [
				{
					id: "tests",
					type: "command",
					command: process.execPath,
					args: ["test"],
					timeoutMs: 5000,
				},
				{
					id: "scope",
					type: "diff_scope",
					baseRef: "HEAD",
					allowedPaths: [scenario.allowed],
					maxChangedFiles: 1,
				},
			],
		};
		const workspace = prepareTrialWorkspace(
			task,
			path.join(outputRoot, "workspaces"),
			"smoke",
		);
		try {
			const trial = await runTrial(task, workspace, {
				artifactDirectory: path.join(outputRoot, "trajectories"),
				env: {
					PATH: process.env.PATH,
					HOME: home,
					TERM: "dumb",
					LOGICIAN_TRUST: "never",
					LOGICIAN_MCP: "0",
					LOGICIAN_HOOKS: "0",
					LOGICIAN_PERSIST_CONFIG: "0",
				},
			});
			const expectedCalls = scenario.expectedCalls ?? scenario.steps.length + 1;
			const executed = provider.calls() === expectedCalls;
			const trace = trial.trajectoryPath
				? readFileSync(trial.trajectoryPath, "utf8")
				: "";
			const records = trace
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line) as Record<string, unknown>);
			const toolResults = records.filter(
				record => record.type === "tool_result",
			);
			const continuation = (
				provider.requests[1]?.messages as
					| Array<{ role?: string; content?: unknown }>
					| undefined
			)?.at(-1);
			const requestErrors = smokeRequestErrors(provider.requests);
			const advertises = (
				request: Record<string, unknown> | undefined,
				name: string,
			) =>
				Array.isArray(request?.tools) &&
				request.tools.some(tool => tool?.function?.name === name);
			const checks = {
				discoveryInitiallyHidden:
					!scenario.discoveredTool ||
					!advertises(provider.requests[0], scenario.discoveredTool),
				discoverySchemaPublished:
					!scenario.discoveredTool ||
					advertises(provider.requests[1], scenario.discoveredTool),
				discoveryLifecycle:
					!scenario.discoveredTool ||
					(advertises(provider.requests[0], "search_tools") &&
						!advertises(provider.requests[0], scenario.discoveredTool) &&
						advertises(provider.requests[1], scenario.discoveredTool) &&
						toolResults.some(
							record =>
								record.name === "search_tools" && record.status === "success",
						) &&
						toolResults.some(
							record =>
								record.name === scenario.discoveredTool &&
								record.status === "success",
						)),
				requestContract: requestErrors.length === 0,
				expectedOutcome: trial.environmentGradedPass === scenario.expectedPass,
				continuationPolicy:
					!scenario.truncateFirstResponse ||
					(trial.metrics.retries === 0 &&
						(scenario.executionProfile === "autonomous"
							? continuation?.role === "user" &&
								/continuation-nudge:length/.test(String(continuation.content))
							: provider.calls() === 1)),
				emptyRecovery:
					!scenario.emptyReplies ||
					(trial.metrics.retries === Math.min(2, scenario.emptyReplies) &&
						provider.requests
							.slice(1, scenario.emptyReplies + 1)
							.every(
								request =>
									JSON.stringify(request.messages) ===
									JSON.stringify(provider.requests[0]?.messages),
							)),
				executedAllSteps: executed,
				completionClaimRecorded:
					trial.agentDeclaredComplete ===
					(scenario.expectedDeclaration ?? true),
				completeArtifact:
					records.some(record => record.type === "metadata") &&
					records.at(-1)?.type === "done",
				toolAccounting:
					trial.metrics.toolCalls === scenario.steps.flat().length,
				verification:
					!scenario.expectedPass ||
					toolResults.some(
						record => record.name === "bash" && record.status === "success",
					),
				recovery:
					scenario.id !== "verification-recovery" ||
					(toolResults.some(
						record => record.name === "bash" && record.status === "error",
					) &&
						toolResults.at(-1)?.status === "success"),
				controlReason:
					scenario.expectedPass ||
					trial.graders.some(
						grader =>
							grader.id === (scenario.failureGrader ?? "scope") &&
							!grader.passed,
					),
			};
			const matched = Object.values(checks).every(Boolean);
			// Count what crossed the wire. Scripted usage fields are fixed placeholders.
			const inputs = provider.requests.map(({ messages, tools }) =>
				JSON.stringify({ messages, tools }),
			);
			const inputTokensByRequest = await Promise.all(
				inputs.map(input => estimateTokens(input)),
			);
			results.push({
				id: scenario.id,
				expectedPass: scenario.expectedPass,
				matched,
				providerCalls: provider.calls(),
				maxInputCharacters: Math.max(0, ...inputs.map(input => input.length)),
				inputTokensByRequest,
				estimatedInputTokens: inputTokensByRequest.reduce(
					(sum, tokens) => sum + tokens,
					0,
				),
				trial,
				checks,
				requestErrors,
			});
		} finally {
			provider.stop();
		}
	}
	const tasks = results.filter(result => result.expectedPass);
	const report = {
		kind: "scripted-harness-reliability" as const,
		generatedAt: new Date().toISOString(),
		summary: {
			passed: results.filter(result => result.matched).length,
			failed: results.filter(result => !result.matched).length,
		},
		positiveTrials: buildReport(tasks.map(result => result.trial)),
		taskCost: {
			encoding: "o200k_base",
			providerCalls: tasks.reduce((sum, r) => sum + r.providerCalls, 0),
			estimatedInputTokens: tasks.reduce(
				(sum, r) => sum + r.estimatedInputTokens,
				0,
			),
		},
		negativeControls: results.filter(result => !result.expectedPass),
		scenarios: results,
	};
	mkdirSync(outputRoot, { recursive: true });
	writeFileSync(
		path.join(outputRoot, "smoke-report.json"),
		`${JSON.stringify(report, null, 2)}\n`,
	);
	return report;
}
