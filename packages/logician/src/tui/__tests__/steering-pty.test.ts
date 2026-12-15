import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runInPty, screenFromPtyResult } from "../testing/pty-harness.ts";

for (const mode of ["draft", "queued", "boundary"]) {
	test(`Send now renders the correction and replacement reply in a real terminal (${mode})`, async () => {
		const requests: Array<Array<{ role: string; content: unknown }>> = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (!new URL(request.url).pathname.endsWith("chat/completions"))
					return Response.json({ tokens: [1], n_ctx: 128000 });
				const payload = (await request.json()) as {
					messages: Array<{ role: string; content: unknown }>;
				};
				requests.push(payload.messages);
				const first = requests.length === 1;
				const chunk = (text: string) =>
					`data: ${JSON.stringify({ id: "test", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`;
				const stream = new ReadableStream({
					start(controller) {
						controller.enqueue(
							new TextEncoder().encode(
								chunk(
									first
										? "ORIGINAL_STREAM"
										: requests.length === 2
											? "STEERING_RENDER_OK"
											: "FOLLOWUP_RENDER_OK",
								),
							),
						);
						const finish = () => {
							controller.enqueue(
								new TextEncoder().encode(
									'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
								),
							);
							controller.close();
						};
						if (!first) finish();
						else if (mode === "boundary") setTimeout(finish, 1800);
					},
				});
				return new Response(stream, {
					headers: { "Content-Type": "text/event-stream" },
				});
			},
		});
		try {
			const root = path.resolve(import.meta.dirname, "../../../../..");
			const result = await runInPty({
				command: process.execPath,
				args: ["run", path.join(root, "packages/logician/src/cli/index.ts")],
				cwd: root,
				env: {
					HOME: mkdtempSync(path.join(tmpdir(), "logician-send-now-")),
					TERM: "xterm-256color",
					LOGICIAN_TRUST: "always",
					LOGICIAN_MCP: "0",
					LOGICIAN_HOOKS: "0",
					LOGICIAN_MODEL: "test-model",
					LOGICIAN_LLM_URL: `http://127.0.0.1:${server.port}`,
				},
				columns: 110,
				rows: 36,
				timeoutMs: 7000,
				actions: [
					{ afterMs: 800, send: "Initial request\r" },
					{
						afterMs: 900,
						send:
							mode === "draft" ? "URGENT_CORRECTION" : "URGENT_CORRECTION\r",
					},
					...(mode === "boundary" ? [] : [{ afterMs: 200, send: "\x05" }]),
					{ afterMs: 1600, resize: { columns: 76, rows: 28 } },
					{ afterMs: 200, resize: { columns: 110, rows: 36 } },
					{ afterMs: 300, send: "FOLLOWUP_AFTER_STEERING\r" },
					{ afterMs: 1300, send: "\x03" },
				],
			});
			assert.equal(requests.length, 3);
			assert.equal(
				requests[1].filter(
					m => m.role === "user" && m.content === "URGENT_CORRECTION",
				).length,
				1,
			);
			const screen = screenFromPtyResult(result, 110, 36).text();
			assert.match(screen, /URGENT_CORRECTION/);
			assert.match(screen, /STEERING_RENDER_OK/);
			assert.match(screen, /FOLLOWUP_RENDER_OK/);
			assert.match(screen, /READY/);
			assert.doesNotMatch(result.output, /TUI render error|TypeError/);
			assert.equal(result.exitCode, 0);
		} finally {
			server.stop(true);
		}
	}, 10000);
}
