import { hooksCommand, inspectHooks } from "../../features/hooks/commands.ts";
import { diagnoseHooks, doctorText } from "../../features/hooks/doctor.ts";

/**
 * `logician hooks ...` entry point. `doctor` is handled here rather than in
 * hooksCommand so a failing report sets a non-zero exit code.
 */
export async function runHooks(args: string[], cwd: string): Promise<void> {
	try {
		if (
			args[1] === "doctor" &&
			!args.includes("--help") &&
			!args.includes("-h")
		) {
			const report = diagnoseHooks(await inspectHooks(cwd));
			process.stdout.write(
				`${
					args.includes("--json")
						? JSON.stringify(report, null, 2)
						: doctorText(report)
				}\n`,
			);
			if (!report.ok) process.exitCode = 1;
			return;
		}
		process.stdout.write(`${await hooksCommand(args.slice(1), cwd)}\n`);
	} catch (error) {
		process.stderr.write(
			`${error instanceof Error ? error.message : String(error)}\n`,
		);
		process.exitCode = 1;
	}
}
