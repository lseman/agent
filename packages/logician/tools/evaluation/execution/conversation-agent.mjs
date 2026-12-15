/** Live evaluation driver: headless turns share a single runtime and shutdown owner. */
import { createAgent } from "../../../src/application/harness.ts";
import { runHeadlessExec } from "../../../src/cli/headless/exec.ts";
import { defaultProjectTrust } from "../../../src/cli/trust.ts";
import { resolveRuntimeConfig } from "../../../src/configuration/runtime-config.ts";
import { resolveTrust } from "../../../src/trust/index.ts";
export async function runConversation(
	agent,
	prompts,
	cwd,
	stdout = process.stdout,
	stderr = process.stderr,
) {
	const totals = {
		tool_calls: 0,
		permission_requests: 0,
		compactions: 0,
		retries: 0,
	};
	const conversationOutput = {
		write(record) {
			const text =
				typeof record === "string" ? record : new TextDecoder().decode(record);
			const parsed = JSON.parse(text);
			if (parsed.type === "metadata") {
				for (const key of Object.keys(totals)) {
					totals[key] += parsed.meta[key] ?? 0;
					parsed.meta[key] = totals[key];
				}
				return stdout.write(`${JSON.stringify(parsed)}\n`);
			}
			return stdout.write(text);
		},
	};
	const turnClient = {
		events: agent.events,
		init: () => agent.init(),
		sendMessage: prompt => agent.sendMessage(prompt),
		stop: async () => {},
		getConfig: () => agent.getConfig(),
		getRunOutcome: () => agent.getRunOutcome?.(),
		respondToPermission: (id, decision) =>
			agent.respondToPermission(id, decision),
		respondToQuestion: (id, answer) => agent.respondToQuestion(id, answer),
	};
	try {
		for (const prompt of prompts) {
			const code = await runHeadlessExec(turnClient, {
				prompt,
				jsonl: true,
				cwd,
				stdout: conversationOutput,
				stderr,
			});
			if (code !== 0) return code;
		}
		return 0;
	} finally {
		await agent.stop();
	}
}
if (import.meta.main) {
	try {
		const [encoded, finalPrompt] = process.argv.slice(2);
		const warmups = JSON.parse(encoded ?? "null");
		if (
			!Array.isArray(warmups) ||
			warmups.length < 1 ||
			warmups.length > 100 ||
			warmups.some(prompt => typeof prompt !== "string" || !prompt.trim()) ||
			!finalPrompt?.trim()
		)
			throw new Error(
				"Usage: conversation-agent.mjs '<JSON array of 1..100 prompts>' '<final prompt>'",
			);
		const cwd = process.cwd();
		const trust = await resolveTrust({
			cwd,
			hasUI: false,
			defaultProjectTrust: defaultProjectTrust(),
		});
		const config = resolveRuntimeConfig(cwd, process.env, {
			loadProjectConfig: trust.trusted,
		});
		for (const warning of config.warnings)
			process.stderr.write(`warning: ${warning}
`);
		process.exitCode = await runConversation(
			createAgent({ ...config.bridge, interactive: false }),
			[...warmups, finalPrompt],
			cwd,
		);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}
`);
		process.exitCode = 1;
	}
}
