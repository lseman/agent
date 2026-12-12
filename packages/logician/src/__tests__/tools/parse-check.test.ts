import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { checkFileParse } from "../../tools/support/auto-repair.ts";

const execFileAsync = promisify(execFile);

test("post-edit parsing never executes code, resolves imports, or confuses runtime errors with syntax", async () => {
	const directory = mkdtempSync(join(tmpdir(), "parse-only-"));
	const marker = join(directory, "executed");
	try {
		for (const extension of [
			"js",
			"mjs",
			"cjs",
			"ts",
			"mts",
			"cts",
			"jsx",
			"tsx",
		]) {
			const file = join(directory, `source.${extension}`);
			writeFileSync(
				file,
				`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "executed"); throw new SyntaxError("runtime error");`,
			);
			expect(await checkFileParse(file)).toBeNull();
			expect(existsSync(marker)).toBe(false);
			writeFileSync(file, "const value = ;");
			expect(await checkFileParse(file)).toBeTruthy();
		}
		const file = join(directory, "typed.tsx");
		writeFileSync(
			file,
			'import missing from "./not-installed"; const node: unknown = <div />;',
		);
		expect(await checkFileParse(file)).toBeNull();
		writeFileSync(join(directory, "notes.md"), "const invalid = ;");
		expect(await checkFileParse(join(directory, "notes.md"))).toBeNull();
		expect(await checkFileParse(join(directory, "missing.ts"))).toBeNull();
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("Node hosts use a parse-only helper with argument-safe file paths", async () => {
	const directory = mkdtempSync(join(tmpdir(), "parse-node-"));
	const file = join(directory, 'quote" name.ts');
	const marker = join(directory, "executed");
	try {
		writeFileSync(
			file,
			`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "executed");`,
		);
		const moduleUrl = new URL(
			"../../tools/support/auto-repair.ts",
			import.meta.url,
		).href;
		const program = `import {checkFileParse} from ${JSON.stringify(moduleUrl)}; console.log(JSON.stringify(await checkFileParse(process.argv[1])));`;
		const valid = await execFileAsync("node", [
			"--input-type=module",
			"--eval",
			program,
			file,
		]);
		expect(JSON.parse(valid.stdout)).toBeNull();
		expect(existsSync(marker)).toBe(false);
		writeFileSync(file, "const invalid = ;");
		const invalid = await execFileAsync("node", [
			"--input-type=module",
			"--eval",
			program,
			file,
		]);
		expect(JSON.parse(invalid.stdout)).toBeTruthy();
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
