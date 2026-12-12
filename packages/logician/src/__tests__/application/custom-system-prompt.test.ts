import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../application/agent-runtime.ts";

test("an explicit runtime system prompt replaces the automatic coding prompt", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-explicit-prompt-"));
	writeFileSync(join(cwd, "AGENTS.md"), "AUTOMATIC_CONTEXT_MARKER");
	const systems: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method !== "POST") return Response.json({ n_ctx: 32768 });
			const body = (await request.json()) as {
				messages: Array<{ role: string; content: string }>;
				stream?: boolean;
			};
			systems.push(
				body.messages
					.filter(message => message.role === "system")
					.map(message => message.content)
					.join("\n"),
			);
			const chunk = {
				choices: [
					{ index: 0, delta: { content: "done" }, finish_reason: "stop" },
				],
			};
			return new Response(
				`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		},
	});
	const runtime = new AgentRuntime({
		cwd,
		baseUrl: server.url.toString(),
		model: "fixture",
		systemPrompt: "EXPLICIT_PROMPT_MARKER",
		executionProfile: "minimal",
		autoStartMcp: false,
		runtimeHooksEnabled: false,
		graphicianEnabled: false,
		fffgrepEnabled: false,
		lsp: { enabled: false },
		repositoryMap: { enabled: false },
		tools: [],
		legroom: { mode: "off" },
	});
	try {
		await runtime.init();
		await runtime.sendMessage("ping");
		expect(systems.length).toBeGreaterThan(0);
		expect(systems[0]?.includes("EXPLICIT_PROMPT_MARKER")).toBe(true);
		expect(systems[0]?.includes("AUTOMATIC_CONTEXT_MARKER")).toBe(false);
		expect(systems[0]?.includes("You are Logician")).toBe(false);
	} finally {
		await runtime.stop();
		server.stop(true);
		rmSync(cwd, { recursive: true, force: true });
	}
});
