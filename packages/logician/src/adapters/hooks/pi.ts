import { record } from "../../engine/extensions/reducers.ts";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionHookOptions,
	ToolCallDecision,
	ToolResultPatch,
} from "../../engine/extensions/types.ts";

interface PiToolCall {
	type: "tool_call";
	toolName: string;
	toolCallId: string;
	input: Record<string, unknown>;
}
interface PiToolResult extends Omit<PiToolCall, "type"> {
	type: "tool_result";
	content: Array<{ type: "text"; text: string }>;
	isError: boolean;
}
interface PiEvents {
	tool_call: PiToolCall;
	tool_result: PiToolResult;
}
interface PiResults {
	tool_call: ToolCallDecision;
	tool_result: Omit<ToolResultPatch, "content"> & {
		content?: Array<{ type: "text"; text: string }>;
	};
}

export interface PiHookAPI {
	on<E extends keyof PiEvents>(
		event: E,
		handler: (
			event: PiEvents[E],
			ctx: ExtensionContext,
		) =>
			| PiResults[E]
			| void
			| Promise<PiResults[E] | undefined>
			| Promise<void>,
		options?: ExtensionHookOptions,
	): () => void;
}

/** Hook-only Pi/OMP adapter. Unsupported APIs are deliberately absent. */
export function adaptPiHooks(
	factory: (api: PiHookAPI) => void | Promise<void>,
): (api: ExtensionAPI) => Promise<void> {
	return async api => {
		const bridge: PiHookAPI = {
			on(event, handler, options) {
				if (event === "tool_call")
					return api.on(
						"tool_call",
						async (native, ctx) => {
							const input = structuredClone(native.input);
							const result = await (
								handler as (event: PiToolCall, ctx: ExtensionContext) => unknown
							)(
								{
									type: "tool_call",
									toolName: native.toolName,
									toolCallId: native.toolCallId,
									input,
								},
								ctx,
							);
							if (result !== undefined && !record(result))
								throw new TypeError("Pi tool_call must return an object");
							return {
								...result,
								args:
									record(result) && record(result.args) ? result.args : input,
							};
						},
						options,
					);
				if (event !== "tool_result")
					throw new Error(`Unsupported Pi hook: ${String(event)}`);
				return api.on(
					"tool_result",
					async (native, ctx) => {
						const result = await (
							handler as (event: PiToolResult, ctx: ExtensionContext) => unknown
						)(
							{
								type: "tool_result",
								toolName: native.toolName,
								toolCallId: native.toolCallId,
								input: native.input,
								content: [{ type: "text", text: native.content }],
								isError: native.isError,
							},
							ctx,
						);
						if (result === undefined) return undefined;
						if (!record(result))
							throw new TypeError("Pi tool_result must return an object");
						if (
							Object.keys(result).some(
								key => !["content", "isError", "terminate"].includes(key),
							)
						)
							throw new Error("Unsupported Pi result fields");
						if (
							result.content !== undefined &&
							(!Array.isArray(result.content) ||
								result.content.some(
									item =>
										!record(item) ||
										item.type !== "text" ||
										typeof item.text !== "string",
								))
						)
							throw new Error("Only text Pi tool results are supported");
						return {
							...result,
							content: Array.isArray(result.content)
								? result.content.map(item => item.text).join("\n")
								: undefined,
						};
					},
					options,
				);
			},
		};
		await factory(bridge);
	};
}
