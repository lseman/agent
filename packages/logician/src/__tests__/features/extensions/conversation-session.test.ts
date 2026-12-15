import { describe, expect, test } from "bun:test";
import { ConversationSession } from "../../../application/conversation/conversation-session.ts";
import type { AgentConfig } from "../../../engine/index.ts";
import { OpenAIBackend } from "../../../engine/index.ts";
import { ExtensionRegistry } from "../../../features/extensions/extensions.ts";

function createConversationSession() {
	const cwd = process.cwd();
	const config = {
		baseUrl: "http://127.0.0.1:1",
		model: "test",
		tools: [],
		cwd,
		maxIterations: 2,
	} as AgentConfig;
	const extensions = new ExtensionRegistry({
		sessionId: "session-1",
		cwd,
		projectTrusted: false,
		extensionDirs: { paths: [] },
	});
	let contextChanges = 0;
	const sessions = new ConversationSession(
		{
			config: () => config,
			backend: new OpenAIBackend({
				baseUrl: config.baseUrl,
				model: config.model,
			}),
			extensionRunner: () => extensions.runner ?? undefined,
			emit: () => {},
			contextChanged: () => contextChanges++,
			contextCompacted: () => {},
		},
		"session-1",
	);
	return { sessions, contextChanges: () => contextChanges };
}

describe("ConversationSession", () => {
	test("owns lazy construction and history restoration", () => {
		const state = createConversationSession();
		expect(state.sessions.current).toBeNull();
		expect(
			state.sessions.restoreHistory([{ role: "user", content: "restored" }]),
		).toBe(true);
		expect(state.sessions.current?.messages).toEqual([
			{ role: "user", content: "restored" },
		]);
		expect(state.contextChanges()).toBe(1);
	});

	test("delegates queue mutation and clearing to its queue collaborator", () => {
		const { sessions } = createConversationSession();
		sessions.ensure();
		sessions.queues.followUp("later");
		sessions.queues.nextTurn("next");
		expect(sessions.queues.snapshot().followUp).toEqual(["later"]);
		expect(sessions.queues.snapshot().nextTurn).toEqual(["next"]);
		expect(sessions.queues.clear()).toEqual({
			steering: [],
			followUp: ["later"],
			nextTurn: ["next"],
		});
	});

	test("drops the owned session as one lifecycle operation", () => {
		const { sessions } = createConversationSession();
		sessions.ensure();
		expect(sessions.current).not.toBeNull();
		sessions.clearAndDrop();
		expect(sessions.current).toBeNull();
	});
});
