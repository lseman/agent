import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { version } from "../../../package.json";

const entry = fileURLToPath(new URL("../../cli/index.ts", import.meta.url));

test.each([
	{ args: ["--help"], expected: "Usage: logician [--session <id>]" },
	{ args: ["-h"], expected: "Use logician exec --help" },
	{
		args: ["exec", "--help"],
		expected: "Run one coding prompt without the TUI.",
	},
	{
		args: ["help", "exec"],
		expected: "Run one coding prompt without the TUI.",
	},
	{ args: ["doctor", "-h"], expected: "Inspect configuration, workspace" },
	{ args: ["--version"], expected: `Logician ${version}` },
])(
	"CLI help exits without starting an agent: $args",
	async ({ args, expected }) => {
		const child = Bun.spawn([process.execPath, entry, ...args], {
			cwd: "/",
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeout: 3000,
		});
		const [stdout, stderr, exit] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect(exit).toBe(0);
		expect(stdout).toContain(expected);
		expect(stderr).toBe("");
	},
);
