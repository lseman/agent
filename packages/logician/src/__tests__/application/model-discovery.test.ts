import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent } from "../../application/harness.ts";

function provider(name: string) {
	let served = name;
	const used: string[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			if (request.method === "GET")
				return Response.json({ data: [{ id: served }] });
			const body = (await request.json()) as { model: string };
			used.push(body.model);
			if (body.model !== served)
				return Response.json(
					{ error: { code: "model_not_found" } },
					{ status: 404 },
				);
			return new Response(
				`data: ${JSON.stringify({ choices: [{ delta: { content: "Done." }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\ndata: [DONE]\n\n`,
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}`,
		used,
		swap: (model: string) => {
			served = model;
		},
		close: () => server.stop(true),
	};
}

test("automatic endpoints keep selection identity while exposing each server's current model", async () => {
	const local = provider("local-one"),
		remote = provider("remote-one");
	const cwd = await mkdtemp(join(tmpdir(), "logician-auto-runtime-"));
	const agent = createAgent({
		cwd,
		baseUrl: local.url,
		model: "auto",
		systemPrompt: "Answer briefly.",
		executionProfile: "minimal",
		runtimeHooksEnabled: false,
		repositoryMap: { enabled: false },
		lsp: { enabled: false },
		todoEnabled: false,
		extensions: { dirs: { user: join(cwd, "extensions"), paths: [] } },
		ttsr: { builtinRules: false, judge: false },
		models: [
			{ name: "local", model: "auto", url: local.url },
			{ name: "remote", model: "auto", url: remote.url },
		],
	});
	const selected: string[] = [];
	const unsub = agent.events.subscribe(({ event }) => {
		if (event.type === "model_select") selected.push(event.model);
	});
	try {
		await agent.sendMessage("first");
		expect(agent.getConfig().resolvedModel).toBe("local-one");
		expect((await agent.getState()).model).toBe("local-one");
		expect(agent.getConfig().model).toBe("auto");
		expect(
			agent.models
				.options()
				.filter(o => o.active)
				.map(o => o.name),
		).toEqual(["local"]);
		const remoteOption = agent.models.options().find(o => o.name === "remote");
		if (!remoteOption) throw new Error("remote option missing");
		agent.models.selectOption(remoteOption.key);
		await agent.sendMessage("remote first");
		remote.swap("remote-replacement");
		await agent.sendMessage("remote after reload");
		expect(agent.getConfig().resolvedModel).toBe("remote-replacement");
		expect(remote.used).toEqual(["remote-one", "remote-replacement"]);
		expect(
			agent.models
				.options()
				.filter(o => o.active)
				.map(o => o.name),
		).toEqual(["remote"]);
		expect(selected).toContain("remote-replacement");
		agent.models.cycle("forward");
		await agent.sendMessage("back to local");
		expect(agent.getConfig().resolvedModel).toBe("local-one");
		expect(local.used).toEqual(["local-one", "local-one"]);
	} finally {
		unsub();
		await agent.stop();
		local.close();
		remote.close();
		await rm(cwd, { recursive: true, force: true });
	}
});
