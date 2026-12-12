import { expect, test } from "bun:test";
import { createCompletionTool } from "../../../features/eval/completion-tool.ts";
import { createKernelManager } from "../../../features/eval/kernel-manager.ts";

test("completion preserves multiline content while routing explicit role prefixes", async () => {
	const requests: Array<{ messages: unknown }> = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async request => {
			requests.push((await request.json()) as { messages: unknown });
			return Response.json({
				choices: [{ message: { content: "done" }, finish_reason: "stop" }],
			});
		},
	});
	const kernel = createKernelManager();
	try {
		const completion = createCompletionTool({
			kernel,
			config: { baseUrl: `http://127.0.0.1:${server.port}` },
		});
		const structured =
			"system:rules\nmore rules\nuser:hello\nassistant:prior answer\nuser:next question";
		const plain = "plain line\nliteral \\n and $& remain text";
		for (const prompt of [structured, plain]) {
			expect(String(await completion.execute({ prompt }, {}))).toContain(
				"Completion started",
			);
		}
		expect(requests[0]?.messages).toEqual([
			{ role: "system", content: "rules\nmore rules" },
			{ role: "user", content: "hello" },
			{ role: "assistant", content: "prior answer" },
			{ role: "user", content: "next question" },
		]);
		expect(requests[1]?.messages).toEqual([{ role: "user", content: plain }]);
	} finally {
		await kernel.stop();
		server.stop(true);
	}
});
