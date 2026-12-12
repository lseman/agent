import { expect, test } from "bun:test";
import type { EvalTrial } from "../contracts/types.ts";
import { buildReport, reportMarkdown } from "../reporting/report.ts";

function trial(overrides: Partial<EvalTrial> = {}): EvalTrial {
	return {
		schemaVersion: 1,
		taskId: "repair",
		trialId: "one",
		startedAt: new Date(0).toISOString(),
		workspace: "/tmp/fixture",
		agentDeclaredComplete: true,
		environmentGradedPass: true,
		graders: [],
		metrics: { durationMs: 10, exitCode: 0, timedOut: false, changedFiles: 1 },
		...overrides,
	};
}

test("reports per-task results without combining replay and execution", () => {
	const markdown = reportMarkdown(
		buildReport([
			trial(),
			trial({
				trialId: "two",
				environmentGradedPass: false,
				metrics: {
					durationMs: 30,
					exitCode: 0,
					timedOut: false,
					changedFiles: 0,
				},
			}),
			trial({ mode: "replay", trialId: "replay" }),
			trial({ taskId: "feature" }),
		]),
	);
	expect(markdown).toContain("| repair | execution | 1/2 | 50.0% | 20 ms |");
	expect(markdown).toContain("| repair | replay | 1/1 | 100.0% | 10 ms |");
	expect(markdown).toContain("| feature | execution | 1/1 | 100.0% | 10 ms |");
	expect(markdown).toContain("no failure diagnostic recorded");
});

test("explains failed execution and graders even when the agent declares completion", () => {
	const markdown = reportMarkdown(
		buildReport([
			trial({
				taskId: "repair|contract\nline",
				environmentGradedPass: false,
				metrics: {
					durationMs: 30,
					exitCode: null,
					timedOut: true,
					changedFiles: 0,
					artifactError: "capture\nfailed",
				},
				graders: [
					{
						id: "tests",
						type: "command",
						passed: false,
						durationMs: 1,
						summary: "expected 2 | got 1",
						evidence: "large private transcript",
					},
				],
			}),
		]),
	);
	expect(markdown).toContain("repair\\|contract line");
	expect(markdown).toContain(
		"agent timed out; agent exit code: unavailable; artifact capture: capture failed; tests: expected 2 \\| got 1",
	);
	expect(markdown).not.toContain("large private transcript");
});

test("empty and successful reports omit failure sections", () => {
	expect(reportMarkdown(buildReport([]))).not.toContain("## Task outcomes");
	expect(reportMarkdown(buildReport([trial()]))).not.toContain(
		"## Failed trials",
	);
});
