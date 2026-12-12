import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

test("Git version labels use one status read without diff or untracked enumeration", async () => {
	const directory = mkdtempSync(join(tmpdir(), "git-version-"));
	const log = join(directory, "commands.jsonl");
	const fakeGit = join(directory, "git");
	try {
		writeFileSync(
			fakeGit,
			`#!${process.execPath}\nimport {appendFileSync} from "node:fs"; appendFileSync(process.env.COMMAND_LOG, JSON.stringify(process.argv.slice(2))+"\\n"); console.log("# branch.head main\\n# branch.oid abcdef0123456789\\n1 .M N... 100644 100644 100644 old new tracked.txt");`,
			{ mode: 0o755 },
		);
		const moduleUrl = new URL(
			"../application/diagnostics/git-status.ts",
			import.meta.url,
		).href;
		const program = `import {getGitVersion} from ${JSON.stringify(moduleUrl)}; console.log(await getGitVersion());`;
		const result = await exec(process.execPath, ["--eval", program], {
			cwd: directory,
			env: {
				...process.env,
				PATH: directory + delimiter + process.env.PATH,
				COMMAND_LOG: log,
			},
		});
		expect(result.stdout.trim()).toBe("main@abcdef01 dirty");
		const commands = readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(commands).toEqual([
			["status", "--porcelain=v2", "--branch", "--untracked-files=no"],
		]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
