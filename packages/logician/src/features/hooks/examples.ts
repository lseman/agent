import { name as packageName } from "../../../package.json";
import type { ExtensionResultMap } from "../../engine/extensions/types.ts";

type Example = {
	description: string;
	body: string;
	fixture: Record<string, unknown>;
};

const examples = {
	tool_call: {
		description: "Block one exact bash command before execution",
		body: `if (event.toolName === "bash" && event.input.command === "deploy") {
      return { block: true, reason: "Use the release workflow." };
    }
    return undefined;`,
		fixture: {
			toolName: "bash",
			toolCallId: "demo",
			input: { command: "deploy" },
		},
	},
	tool_result: {
		description: "Annotate a failed test command",
		body: `if (event.toolName === "bash" && event.input.command === "bun test" && event.isError) {
      return { content: event.content + "\\nCheck the first failing assertion." };
    }
    return undefined;`,
		fixture: {
			toolName: "bash",
			toolCallId: "demo",
			input: { command: "bun test" },
			content: "1 test failed",
			isError: true,
		},
	},
	before_agent_start: {
		description: "Append a project convention to the system prompt",
		body: `return { systemPrompt: event.context.systemPrompt + "\\nUse Bun for tests." };`,
		fixture: {
			context: {
				messages: [],
				prompt: "Fix the tests",
				systemPrompt: "You are a coding assistant.",
			},
		},
	},
	context: {
		description: "Add a temporary reminder to the outgoing request",
		body: `return {
      messages: [
        ...event.context.messages,
        { role: "user" as const, content: "Mention which tests you ran." },
      ],
    };`,
		fixture: {
			context: {
				iteration: 1,
				messages: [{ role: "user", content: "Check the project" }],
			},
		},
	},
	before_provider_request: {
		description: "Set a request timeout for one model",
		body: `if (event.context.model === "local") return { timeoutMs: 60000 };
    return undefined;`,
		fixture: { context: { model: "local", iteration: 1, streamOptions: {} } },
	},
} satisfies Record<keyof ExtensionResultMap, Example>;

export const nativeFixtureEvents = Object.keys(examples);

/**
 * Print a native hook example: the event list when called bare, otherwise a
 * TypeScript factory, or its matching fixture with --fixture. Nothing here runs
 * the hook.
 *
 * hookExample(["tool_call"]) // factory source for the tool_call event
 */
export function hookExample(args: string[]): string {
	const [event, option] = args;
	if (!event)
		return [
			...Object.entries(examples).map(
				([name, example]) => `${name}  ${example.description}`,
			),
			"",
			"Print a TypeScript factory with logician hooks example <event>.",
			"Add --fixture for the matching JSON input. Neither command runs the hook.",
		].join("\n");
	if (
		!Object.hasOwn(examples, event) ||
		args.length > 2 ||
		(option !== undefined && option !== "--fixture")
	)
		throw new Error(
			`Usage: logician hooks example [${nativeFixtureEvents.join("|")}] [--fixture]`,
		);
	const example = examples[event as keyof typeof examples];
	if (option) return JSON.stringify(example.fixture, null, 2);
	return `import type { ExtensionAPI } from "${packageName}/hooks";

export default function (api: ExtensionAPI) {
  api.on("${event}", event => {
    ${example.body}
  });
}`;
}
