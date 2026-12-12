import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { AgentRuntime } from "../../application/agent-runtime.ts";

test("runtimes own independent named processes and shutdown cleanup", async () => {
	const root = mkdtempSync("/tmp/logician-runtime-hubs-");
	const options = {
		cwd: root,
		baseUrl: "http://127.0.0.1:1",
		model: "test",
		runtimeHooksEnabled: false,
		autoStartMcp: false,
	};
	const first = new AgentRuntime(options);
	const second = new AgentRuntime(options);
	try {
		const firstTool = first.getTools().get("hub");
		const secondTool = second.getTools().get("hub");
		if (!firstTool || !secondTool) throw new Error("Missing hub tool");
		const launch = (label: string) => ({
			op: "start",
			name: "server",
			application: process.execPath,
			args: [
				"-e",
				`console.log("${label} READY"); process.stdin.on("data", () => console.log("${label} PONG")); setInterval(() => {}, 1000);`,
			],
			ready: '{"log":"READY","timeout":2}',
		});
		await firstTool.execute(launch("FIRST"), { cwd: root });
		await secondTool.execute(launch("SECOND"), { cwd: root });
		expect(
			await firstTool.execute({ op: "logs", name: "server" }, { cwd: root }),
		).toContain("FIRST READY");
		expect(
			await secondTool.execute({ op: "logs", name: "server" }, { cwd: root }),
		).toContain("SECOND READY");
		await first.stop();
		expect(
			await firstTool.execute(
				{ op: "describe", name: "server" },
				{ cwd: root },
			),
		).toContain("Status: killed");
		await secondTool.execute(
			{ op: "send", name: "server", input: "ping" },
			{ cwd: root },
		);
		const response = await secondTool.execute(
			{ op: "wait", name: "server", pattern: "SECOND PONG", timeout: 2 },
			{ cwd: root },
		);
		expect(response).toContain("found in process output");
		await second.stop();
		expect(
			await secondTool.execute(
				{ op: "describe", name: "server" },
				{ cwd: root },
			),
		).toContain("Status: killed");
		const rejected = await firstTool.execute(launch("LATE"), { cwd: root });
		expect(rejected).toMatchObject({ isError: true });
	} finally {
		await Promise.allSettled([first.stop(), second.stop()]);
		rmSync(root, { recursive: true, force: true });
	}
}, 6000);
