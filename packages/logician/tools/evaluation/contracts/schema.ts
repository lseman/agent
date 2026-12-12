import { assertTimeoutMs } from "./timeouts.ts";
import {
	EVAL_SCHEMA_VERSION,
	type EvalCorpus,
	type EvalTask,
} from "./types.ts";

function object(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error(`${label} must be an object`);
	return value as Record<string, unknown>;
}

function nonEmpty(value: unknown, label: string): string {
	if (typeof value !== "string" || value.trim() === "")
		throw new Error(`${label} must be a non-empty string`);
	return value;
}

function command(value: Record<string, unknown>, label: string): void {
	nonEmpty(value.command, `${label}.command`);
	if (
		value.args !== undefined &&
		(!Array.isArray(value.args) ||
			value.args.some(arg => typeof arg !== "string"))
	)
		throw new Error(`${label}.args must be strings`);
	assertTimeoutMs(value.timeoutMs, `${label}.timeoutMs`);
}

export function validateTask(value: unknown, label = "task"): EvalTask {
	const task = object(value, label);
	if (task.schemaVersion !== EVAL_SCHEMA_VERSION)
		throw new Error(`${label}.schemaVersion must be ${EVAL_SCHEMA_VERSION}`);
	const id = nonEmpty(task.id, `${label}.id`);
	if (!/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(id))
		throw new Error(`${label}.id must be a safe identifier`);
	nonEmpty(task.title, `${label}.title`);
	nonEmpty(task.prompt, `${label}.prompt`);
	if (
		!["bugfix", "feature", "refactor", "docs", "investigation"].includes(
			String(task.kind),
		)
	)
		throw new Error(`${label}.kind is invalid`);
	const fixture = object(task.fixture, `${label}.fixture`);
	nonEmpty(fixture.repository, `${label}.fixture.repository`);
	nonEmpty(fixture.revision, `${label}.fixture.revision`);
	const agent = object(task.agent, `${label}.agent`);
	command(agent, `${label}.agent`);
	if (task.limits !== undefined) {
		const limits = object(task.limits, `${label}.limits`);
		assertTimeoutMs(limits.wallTimeMs, `${label}.limits.wallTimeMs`);
		if (limits.maxTokens !== undefined || limits.maxCostUsd !== undefined)
			throw new Error(
				"Evaluation token/cost limits are not enforced; use wallTimeMs",
			);
	}
	if (!Array.isArray(task.graders) || task.graders.length === 0)
		throw new Error(`${label}.graders must contain at least one grader`);
	const graderIds = new Set<string>();
	for (const [index, raw] of task.graders.entries()) {
		const grader = object(raw, `${label}.graders[${index}]`);
		const graderId = nonEmpty(grader.id, `${label}.graders[${index}].id`);
		if (graderIds.has(graderId))
			throw new Error(`duplicate grader id: ${graderId}`);
		graderIds.add(graderId);
		if (
			!["command", "file_contains", "file_absent", "diff_scope"].includes(
				String(grader.type),
			)
		)
			throw new Error(`${label}.graders[${index}].type is invalid`);
		if (grader.type === "command")
			command(grader, `${label}.graders[${index}]`);
		if (grader.type === "file_contains") {
			nonEmpty(grader.path, `${label}.graders[${index}].path`);
			nonEmpty(grader.pattern, `${label}.graders[${index}].pattern`);
		}
		if (grader.type === "file_absent")
			nonEmpty(grader.path, `${label}.graders[${index}].path`);
		if (grader.type === "diff_scope") {
			nonEmpty(grader.baseRef, `${label}.graders[${index}].baseRef`);
			if (
				!Array.isArray(grader.allowedPaths) ||
				grader.allowedPaths.length === 0 ||
				grader.allowedPaths.some(
					value => typeof value !== "string" || !value.trim(),
				)
			)
				throw new Error(
					`${label}.graders[${index}].allowedPaths must not be empty`,
				);
			if (
				grader.maxChangedFiles !== undefined &&
				(!Number.isSafeInteger(grader.maxChangedFiles) ||
					Number(grader.maxChangedFiles) < 0)
			)
				throw new Error("maxChangedFiles must be a non-negative safe integer");
		}
	}
	return value as EvalTask;
}

export function validateCorpus(value: unknown): EvalCorpus {
	const corpus = object(value, "corpus");
	if (corpus.schemaVersion !== EVAL_SCHEMA_VERSION)
		throw new Error(`corpus.schemaVersion must be ${EVAL_SCHEMA_VERSION}`);
	nonEmpty(corpus.name, "corpus.name");
	if (!Array.isArray(corpus.tasks) || corpus.tasks.length === 0)
		throw new Error("corpus.tasks must contain at least one task");
	const ids = new Set<string>();
	for (const [index, raw] of corpus.tasks.entries()) {
		const task = validateTask(raw, `corpus.tasks[${index}]`);
		if (ids.has(task.id)) throw new Error(`duplicate task id: ${task.id}`);
		ids.add(task.id);
	}
	return value as EvalCorpus;
}
