import { runAgentLoop } from "../../../engine/execution/agent-loop.ts";
import type { AgentConfig, LLMBackend, Tool } from "../../../engine/index.ts";
import type { HookEvaluator } from "./index.ts";

/** Model-backed checks run separately from the conversation and never recurse into hooks. */
export function createHookEvaluator(dependencies: {
	config: () => AgentConfig;
	backend: () => LLMBackend;
	tools: () => readonly Tool[];
}): HookEvaluator {
	return async (command, input, signal) => {
		const config = dependencies.config();
		const backend = dependencies
			.backend()
			.withModel(command.model ?? config.model);
		const tools =
			command.type === "agent"
				? dependencies
						.tools()
						.filter(
							tool =>
								tool.readOnly === true ||
								["read", "grep", "glob"].includes(tool.name),
						)
				: [];
		const prompt = command.prompt ?? command.agent;
		if (!prompt) throw new Error("Model hook requires a prompt.");
		const content = prompt.includes("$ARGUMENTS")
			? prompt.replaceAll("$ARGUMENTS", () => input)
			: `${prompt}\n\nHook input:\n${input}`;
		const messages = await runAgentLoop(
			{
				systemPrompt:
					'Evaluate the hook condition using the supplied input. Inspect files if needed. Return only JSON: {"ok":true} to allow, or {"ok":false,"reason":"specific failure"} to block.',
				messages: [],
				tools,
				cwd: config.cwd,
			},
			[{ role: "user", content }],
			{
				model: backend.model,
				backend,
				signal,
				tools,
				cwd: config.cwd,
				allowedPaths: config.allowedPaths,
				allowAllPaths: config.allowAllPaths,
				permissions: config.permissions,
				onPermissionRequest: config.onPermissionRequest,
				executionProfile: "minimal",
				maxIterations: command.type === "agent" ? 8 : 1,
				maxTokens: 1024,
				maxRetries: 0,
			},
			() => {},
		);
		signal.throwIfAborted();
		const answer =
			messages
				.findLast(message => message.role === "assistant")
				?.content?.trim() ?? "";
		const parsed: unknown = JSON.parse(
			answer.replace(/^```(?:json)?\s*|\s*```$/g, ""),
		);
		if (
			!parsed ||
			typeof parsed !== "object" ||
			Array.isArray(parsed) ||
			!("ok" in parsed) ||
			typeof parsed.ok !== "boolean"
		)
			throw new Error("Hook evaluator must return a JSON boolean ok field.");
		return {
			ok: parsed.ok,
			...("reason" in parsed && typeof parsed.reason === "string"
				? { reason: parsed.reason }
				: {}),
		};
	};
}
