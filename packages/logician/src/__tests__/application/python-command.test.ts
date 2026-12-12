import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../application/agent-runtime.ts";

async function untilFile(file: string) {
	const deadline = Date.now() + 3000;
	while (!existsSync(file)) {
		if (Date.now() > deadline) throw new Error("Python command did not start");
		await Bun.sleep(5);
	}
}

for (const shutdown of [false, true]) {
	test(shutdown
		? "runtime shutdown drains Python commands and closes admission"
		: "runtime interruption stops direct Python and protects conversation switching", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "logician-python-runtime-"));
		const runtime = new AgentRuntime({
			cwd,
			baseUrl: "http://127.0.0.1:1",
			model: "test",
			runtimeHooksEnabled: false,
			autoStartMcp: false,
		});
		const ready = join(cwd, "ready");
		const late = join(cwd, "late");
		try {
			const location = await runtime.executePythonCommand(
				"import os; old_state = 42; print(os.getcwd())",
			);
			expect(location.output.trim()).toBe(cwd);
			const pending = runtime.executePythonCommand(
				"import os, time\nopen('ready', 'w').write(str(os.getpid()))\ntime.sleep(0.2)\nopen('late', 'w').write('late')",
			);
			await untilFile(ready);
			const pid = Number(readFileSync(ready, "utf8"));
			expect(runtime.isActive()).toBe(true);
			expect(() => runtime.useConversationSession("other-session")).toThrow(
				"Interrupt active work",
			);
			if (shutdown) await runtime.stop();
			else await runtime.cancel();
			expect((await pending).error).toContain("aborted");
			expect(runtime.isActive()).toBe(false);
			if (process.platform !== "win32")
				expect(() => process.kill(pid, 0)).toThrow();
			await Bun.sleep(250);
			expect(existsSync(late)).toBe(false);
			if (shutdown)
				await expect(
					runtime.executePythonCommand("print('late')"),
				).rejects.toThrow("stopped accepting Python");
			else
				expect(
					(
						await runtime.executePythonCommand(
							"print('old_state' in globals())",
						)
					).output.trim(),
				).toBe("False");
		} finally {
			await runtime.stop();
			rmSync(cwd, { recursive: true, force: true });
		}
	}, 5000);
}
