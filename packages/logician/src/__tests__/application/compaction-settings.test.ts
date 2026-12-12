import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeConfiguration } from "../../application/configuration/runtime-configuration.ts";
import { ConversationSession } from "../../application/conversation/conversation-session.ts";
import type { AgentConfig, LLMBackend } from "../../engine/index.ts";
import { ExtensionRegistry } from "../../features/extensions/extensions.ts";

test("a live compaction toggle survives recreation of the actual session compactor", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-compaction-setting-"));
	const compaction = {
		enabled: false,
		mode: "shake" as const,
		reserveTokens: 95_000,
		keepRecentTokens: 1000,
	};
	const config: AgentConfig = {
		cwd,
		baseUrl: "http://fake",
		model: "fake",
		tools: [],
		maxTokens: 128,
		contextWindowTokens: 100_000,
		runtimeHooksEnabled: false,
		proactiveCompactionEnabled: false,
		continuationEnabled: false,
	};
	const backend: LLMBackend = {
		model: "fake",
		withModel: () => backend,
		generate: async () => ({
			content: "done",
			toolCalls: [],
			stopReason: "stop",
		}),
		remote: async () => ({ summary: "unused", preserveData: {} }),
	};
	let compactions = 0;
	let applicationCompactions = 0;
	config.onEvent = event => {
		if (event.type === "compaction") applicationCompactions++;
	};
	const extensions = new ExtensionRegistry({
		sessionId: "test",
		cwd,
		projectTrusted: false,
	});
	const sessions = new ConversationSession(
		{
			config: () => config,
			backend,
			extensions: () => extensions,
			compaction,
			emit: event => {
				if (event.type === "compaction") compactions++;
			},
			contextChanged: () => {},
			contextCompacted: () => {},
			ttsrManager: null,
		},
		"test",
	);
	const settings = new RuntimeConfiguration({
		config,
		backend: { setDefaultThinkingLevel: () => {} },
		session: () => sessions.current,
		sessionId: () => "test",
		tools: {
			setGraphicianEnabled: () => {},
			setFffgrepEnabled: () => {},
		},
		interactions: { mode: "acceptAll" },
		legroom: { isEnabled: () => false, setEnabled: () => {} },
		defaultTools: () => [],
		emit: () => {},
		postEditDiagnostics: false,
		compaction,
	});
	const history = () =>
		Array.from({ length: 12 }, (_, index) => ({
			role: "user" as const,
			content: Array.from(
				{ length: 800 },
				(_, key) => `observation-${index}-key-${key}`,
			).join(" "),
		}));
	try {
		sessions.ensure();
		settings.update({ proactiveCompactionEnabled: true });
		sessions.drop();
		const enabled = sessions.ensure();
		enabled.observe({
			event: event => {
				if (event.type === "compaction") compactions++;
			},
		});
		enabled.setHistory(history());
		await enabled.prompt("Continue.");
		expect(compactions).toBeGreaterThan(0);
		expect(applicationCompactions).toBeGreaterThan(0);
		expect(applicationCompactions).toBe(compactions / 2);
		settings.update({ proactiveCompactionEnabled: false });
		sessions.drop();
		compactions = 0;
		applicationCompactions = 0;
		const disabled = sessions.ensure();
		disabled.observe({
			event: event => {
				if (event.type === "compaction") compactions++;
			},
		});
		disabled.setHistory(history());
		await disabled.prompt("Continue.");
		expect(compactions).toBe(0);
		expect(applicationCompactions).toBe(0);
		await sessions.compact("shake");
		expect(applicationCompactions).toBe(1);
		expect(compactions).toBe(2);
	} finally {
		await sessions.abort();
		rmSync(cwd, { recursive: true, force: true });
	}
});
