import { resolveRuntimeConfig } from "../../configuration/runtime-config.ts";
import { resolveTrust } from "../../trust/index.ts";
import { parseExecArgs, runHeadlessExec } from "../headless/exec.ts";
import { defaultProjectTrust } from "../trust.ts";
export async function runExec(args: string[], cwd: string): Promise<void> {
	try {
		const execArgs = parseExecArgs(args.slice(1));
		const trust = await resolveTrust({
			cwd,
			hasUI: false,
			defaultProjectTrust: defaultProjectTrust(),
		});
		const runtimeConfig = resolveRuntimeConfig(cwd, process.env, {
			loadProjectConfig: trust.trusted,
		});
		for (const warning of runtimeConfig.warnings) {
			process.stderr.write(`warning: ${warning}\n`);
		}
		const { AgentRuntime } = await import("../../application/index.ts");
		const bridge = new AgentRuntime({
			...runtimeConfig.bridge,
			interactive: false,
		});
		process.exitCode = await runHeadlessExec(bridge, {
			...execArgs,
			cwd,
			stdout: process.stdout,
			stderr: process.stderr,
		});
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		process.stderr.write(`${message}\n`);
		process.exitCode = 2;
	}
}
