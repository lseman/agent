import { expect, test } from "bun:test";
import type { AgentProtocolNotification } from "../../../src/engine/contracts/protocol.ts";

const entry = "../execution/conversation-agent.mjs";
const { runConversation } = await import(entry);

for (const failsAt of [0, 2]) {
	test(`conversation shares one client, counts all turns and stops once (failure turn ${failsAt})`, async () => {
		let subscriber:
			| ((notification: AgentProtocolNotification) => void)
			| undefined;
		let stopped = 0;
		let outcome = "completed";
		const prompts: string[] = [];
		const agent = {
			events: {
				subscribe: (
					handler: (notification: AgentProtocolNotification) => void,
				) => {
					subscriber = handler;
					return () => {
						subscriber = undefined;
					};
				},
				onError: () => () => {},
			},
			init: async () => ({}),
			sendMessage: async (prompt: string) => {
				prompts.push(prompt);
				// The real headless serializer owns event accounting for each turn.
				subscriber?.({
					event: {
						type: "tool_execution_start",
						toolName: "read",
						toolCallId: "tool",
						args: {},
					},
				} as AgentProtocolNotification);
				subscriber?.({
					event: {
						type: "tool_execution_end",
						toolName: "read",
						toolCallId: "tool",
						result: "ok",
					},
				} as AgentProtocolNotification);
				outcome = prompts.length === failsAt ? "failed" : "completed";
			},
			stop: async () => {
				stopped++;
			},
			getConfig: () => ({ baseUrl: "http://localhost", model: "fake" }),
			getRunOutcome: () => ({ status: outcome }),
			respondToPermission: () => false,
			respondToQuestion: () => false,
		};
		let output = "";
		const code = await runConversation(
			agent,
			["remember", "planning", "implement"],
			"/tmp",
			{
				write: (value: string) => {
					output += value;
					return true;
				},
			},
			{ write: () => true },
		);
		expect(code).toBe(failsAt ? 1 : 0);
		expect(prompts).toEqual(
			failsAt
				? ["remember", "planning"]
				: ["remember", "planning", "implement"],
		);
		expect(stopped).toBe(1);
		const metadata = output
			.trim()
			.split("\n")
			.map(line => JSON.parse(line))
			.filter(record => record.type === "metadata");
		expect(metadata.at(-1).meta.tool_calls).toBe(prompts.length);
		expect(subscriber).toBeUndefined();
	});
}

test("real conversation entry retains the first requirement through 25 HTTP-backed user turns", async () => {
	const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import(
		"node:fs"
	);
	const { tmpdir } = await import("node:os");
	const { default: path } = await import("node:path");
	const { runProcess } = await import("../execution/process.ts");
	const { startScriptedProvider } = await import("../smoke/provider.ts");
	const directory = mkdtempSync(
		path.join(tmpdir(), "logician-conversation-http-"),
	);
	const provider = startScriptedProvider({
		id: "conversation",
		fixture: "calculator-bug",
		allowed: "src",
		expectedPass: true,
		steps: [],
	});
	try {
		mkdirSync(path.join(directory, ".logician"));
		writeFileSync(
			path.join(directory, ".logician/settings.json"),
			JSON.stringify({
				baseUrl: provider.url,
				model: "scripted-harness",
				permissionMode: "acceptAll",
				executionProfile: "minimal",
				continuationEnabled: false,
				hooks: false,
				compaction: { enabled: false },
				autoRetryEnabled: false,
				todoEnabled: false,
				inferenceMode: "none",
				thinkingLevel: "off",
				contextWindowTokens: 128000,
				graphicianEnabled: false,
				fffgrepEnabled: false,
				rtkProxyEnabled: false,
				lsp: { enabled: false },
				legroom: { mode: "off" },
			}),
		);
		const warmups = [
			"Remember the receipt prefix HARBOR.",
			...Array.from(
				{ length: 23 },
				(_, index) => `Planning ${index + 1}: acknowledge only.`,
			),
		];
		const result = await runProcess(
			process.execPath,
			[
				path.resolve(
					import.meta.dirname,
					"../execution/conversation-agent.mjs",
				),
				JSON.stringify(warmups),
				"Apply our first requirement.",
			],
			{
				cwd: directory,
				timeoutMs: 15000,
				env: {
					PATH: process.env.PATH,
					HOME: directory,
					TERM: "dumb",
					LOGICIAN_TRUST: "never",
					LOGICIAN_MCP: "0",
					LOGICIAN_HOOKS: "0",
					LOGICIAN_PERSIST_CONFIG: "0",
				},
			},
		);
		expect(result.exitCode).toBe(0);
		expect(result.timedOut).toBe(false);
		expect(provider.calls()).toBe(25);
		const final = provider.requests.at(-1);
		const messages = final?.messages as Array<{
			role: string;
			content: string;
		}>;
		expect(messages.filter(message => message.role === "user")).toHaveLength(
			25,
		);
		expect(
			messages.find(message => message.role === "user")?.content,
		).toContain("HARBOR");
		const records = result.stdout
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(records.filter(record => record.type === "metadata")).toHaveLength(
			25,
		);
		expect(
			records.filter(record => record.type === "metadata").at(-1).meta.status,
		).toBe("completed");
	} finally {
		provider.stop();
		rmSync(directory, { recursive: true, force: true });
	}
}, 20000);
