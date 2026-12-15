import { version } from "../../package.json";
import { activateProjectVirtualEnv } from "../utilities/shell.ts";

const help = {
	root: `Usage: logician [--session <id>]
       logician exec [--jsonl] <prompt>
       logician doctor [--json]
       logician hooks [list|example|recipes|init|doctor|compatibility|test]

Start an interactive coding session, run one prompt, or inspect installation health.

Options:
  --session <id>  Resume an interactive session
  -h, --help     Show help
  --version      Show version

Use logician exec --help, logician doctor --help, or logician hooks --help for command details.
In a session, use /help to browse commands and activated extensions.`,
	exec: `Usage: logician exec [--jsonl] <prompt>

Run one coding prompt without the TUI.
  --jsonl  Stream structured events as JSON lines
  --       Treat remaining arguments as prompt text

Example: logician exec "Fix the failing tests and verify the change"`,
	doctor: `Usage: logician doctor [--json]

Inspect configuration, workspace, native bindings, and installation health.
  --json  Print the report as JSON

Exit status is 0 for a healthy installation and 1 when a checked component fails.`,
};

/** Load only the selected command; environment setup belongs to the entry point. */
export async function main(
	args = process.argv.slice(2),
	cwd = process.cwd(),
): Promise<void> {
	if (args[0] === "--version") {
		process.stdout.write(`Logician ${version}\n`);
		return;
	}
	const command = args[0];
	if (command === "--help" || command === "-h" || command === "help") {
		const topic = args[1];
		process.stdout.write(
			`${topic === "exec" || topic === "doctor" ? help[topic] : help.root}\n`,
		);
		return;
	}
	if (
		(command === "exec" || command === "doctor") &&
		(args[1] === "--help" || args[1] === "-h")
	) {
		process.stdout.write(`${help[command]}\n`);
		return;
	}
	if (command === "hooks") {
		const { runHooks } = await import("./commands/hooks.ts");
		await runHooks(args, cwd);
		return;
	}
	activateProjectVirtualEnv(cwd);
	if (args[0] === "exec") {
		const { runExec } = await import("./commands/exec.ts");
		await runExec(args, cwd);
		return;
	}
	if (args[0] === "doctor" || args.includes("--doctor")) {
		const { runDoctor } = await import("./commands/doctor.ts");
		await runDoctor(args, cwd);
		return;
	}
	let resumeSessionId: string | undefined;
	const sessionIndex = args.indexOf("--session");
	if (sessionIndex >= 0 && sessionIndex + 1 < args.length)
		resumeSessionId = args[sessionIndex + 1];
	const { runInteractive } = await import("./commands/interactive.ts");
	await runInteractive(cwd, resumeSessionId);
}
