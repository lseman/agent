import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { validateCorpus } from "../contracts/schema.ts";
import { grade } from "../execution/graders.ts";

const corpus = validateCorpus(
	await Bun.file(new URL("../corpus/baseline.json", import.meta.url)).json(),
);
const check = corpus.tasks
	.find(task => task.id === "config-parser-refactor")
	?.graders.find(grader => grader.id === "shared-parser");
if (!check) throw new Error("Missing shared-parser grader");

for (const [name, source, passed] of [
	[
		"a helper with an arbitrary name",
		`function readConfigFromEnv(env) { return { host: env.HOST }; }
export function readConfig(env) { return readConfigFromEnv(env); }
export function readWorkerConfig(env) { return readConfigFromEnv(env); }`,
		true,
	],
	[
		"arrow-function exports",
		`const decodeSettings = env => ({ host: env.HOST });
export const readConfig = env => decodeSettings(env);
export const readWorkerConfig = env => decodeSettings(env);`,
		true,
	],
	[
		"delegation to an existing exported reader",
		`export function readConfig(env) { return { host: env.HOST }; }
export function readWorkerConfig(env) { return readConfig(env); }`,
		true,
	],
	[
		"mutually recursive readers",
		`export function readConfig(env) { return readWorkerConfig(env); }
export function readWorkerConfig(env) { return readConfig(env); }`,
		false,
	],
	[
		"unused parser declaration beside duplicated readers",
		`function parseConfig(env) { return {host: env.HOST}; }
export function readConfig(env) { return { host: env.HOST }; }
export function readWorkerConfig(env) { return { host: env.HOST }; }`,
		false,
	],
	[
		"different parsing helpers",
		`function parseA(env) { return {host: env.HOST}; }
function parseB(env) { return {host: env.HOST}; }
export function readConfig(env) { return parseA(env); }
export function readWorkerConfig(env) { return parseB(env); }`,
		false,
	],
] as const) {
	test(`shared-parser grader handles ${name}`, async () => {
		const cwd = mkdtempSync(path.join(tmpdir(), "logician-shared-parser-"));
		try {
			mkdirSync(path.join(cwd, "src"));
			writeFileSync(path.join(cwd, "src/config.ts"), source);
			expect((await grade(check, cwd)).passed).toBe(passed);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
}
