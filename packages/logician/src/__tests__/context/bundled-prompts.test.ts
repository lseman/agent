import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { composer } from "../../context/system-prompts/composer.ts";

test("standalone prompt composer retains modules without external Markdown assets", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "logician-prompt-bundle-"));
	try {
		const entry = path.join(directory, "entry.ts");
		const binary = path.join(directory, "prompt-check");
		const modulePath = path.resolve(
			import.meta.dirname,
			"../../context/system-prompts/composer.ts",
		);
		writeFileSync(
			entry,
			`import { composer } from ${JSON.stringify(modulePath)};\nprocess.stdout.write(composer({ include: ["01-identity", "05-tool-policy"] }).assemble());\n`,
		);
		execFileSync(
			process.execPath,
			["build", entry, "--compile", "--outfile", binary],
			{ stdio: "pipe", timeout: 10000 },
		);
		rmSync(entry);
		const actual = execFileSync(binary, [], {
			cwd: directory,
			encoding: "utf8",
			timeout: 5000,
		});
		assert.equal(
			actual,
			composer({ include: ["01-identity", "05-tool-policy"] }).assemble(),
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 20000);
