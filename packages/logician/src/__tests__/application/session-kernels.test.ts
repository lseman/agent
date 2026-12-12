import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../application/agent-runtime.ts";
import { createEvalTool } from "../../features/eval/eval-tool.ts";
import { SessionKernels } from "../../features/eval/session-kernels.ts";

test("held eval tools preserve same-session state and cannot leak state across kernel handoffs", async () => {
	const kernels = new SessionKernels({}, "A");
	const tool = createEvalTool({ kernel: kernels });
	try {
		await tool.execute({ language: "python", code: "secret = 42" }, {});
		await tool.execute({ language: "js", code: "globalThis.secret = 42" }, {});
		const previous = [kernels.pythonState().pid, kernels.jsState().pid];
		kernels.use("A");
		expect(
			(
				await kernels.eval({ language: "python", code: "print(secret)" })
			).output.trim(),
		).toBe("42");
		expect(kernels.pythonState().pid).toBe(previous[0]);
		kernels.use("B");
		const python = await tool.execute(
			{ language: "python", code: "print('secret' in globals())" },
			{},
		);
		const js = await tool.execute(
			{ language: "js", code: "console.log('secret' in globalThis)" },
			{},
		);
		expect(python).toBe("False");
		expect(js).toBe("false");
		if (process.platform !== "win32")
			for (const pid of previous)
				if (pid) expect(() => process.kill(pid, 0)).toThrow();
		kernels.use("A");
		expect(
			await tool.execute(
				{ language: "python", code: "print('secret' in globals())" },
				{},
			),
		).toBe("False");
		await kernels.stop();
		const closed = await tool.execute(
			{ language: "python", code: "print('late')" },
			{},
		);
		expect(typeof closed === "string" ? false : closed.isError).toBe(true);
	} finally {
		await kernels.stop();
	}
});

test("an evaluation queued before a handoff cannot execute in the replacement conversation", async () => {
	const kernels = new SessionKernels({}, "A");
	try {
		const stale = kernels.eval({ language: "python", code: "leaked = 42" });
		kernels.use("B");
		expect((await stale).error).toContain("Conversation changed");
		expect(
			(
				await kernels.eval({
					language: "python",
					code: "print('leaked' in globals())",
				})
			).output.trim(),
		).toBe("False");
	} finally {
		await kernels.stop();
	}
});

test("runtime conversation switching resets idle Python state while same/blank identities preserve it", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-session-python-"));
	const runtime = new AgentRuntime({
		cwd,
		baseUrl: "http://127.0.0.1:1",
		model: "test",
		runtimeHooksEnabled: false,
		autoStartMcp: false,
	});
	try {
		runtime.useConversationSession("A");
		await runtime.executePythonCommand("secret = 42");
		runtime.useConversationSession("A");
		runtime.useConversationSession(" ");
		expect(
			(await runtime.executePythonCommand("print(secret)")).output.trim(),
		).toBe("42");
		runtime.useConversationSession("B");
		expect(
			(
				await runtime.executePythonCommand("print('secret' in globals())")
			).output.trim(),
		).toBe("False");
	} finally {
		await runtime.stop();
		rmSync(cwd, { recursive: true, force: true });
	}
});
