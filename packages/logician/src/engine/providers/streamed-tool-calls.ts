import type { ToolCall } from "../contracts/messages.ts";
import { BackendError } from "./backend-errors.ts";

/** Retains provider indexes without allocating or scanning a sparse array. */
export class StreamedToolCalls {
	private readonly calls = new Map<number, ToolCall>();
	get(index: unknown): ToolCall {
		if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0)
			throw new BackendError({
				category: "client",
				message: "Provider tool-call index must be a non-negative safe integer",
			});
		let call = this.calls.get(index);
		if (!call) {
			call = { id: "", name: "", arguments: "" };
			this.calls.set(index, call);
		}
		return call;
	}

	rawSnapshot(): ToolCall[] {
		return [...this.calls.entries()]
			.sort(([left], [right]) => left - right)
			.map(([, call]) => ({ ...call }));
	}

	snapshot(emptyArguments = ""): ToolCall[] {
		return [...this.calls.entries()]
			.sort(([left], [right]) => left - right)
			.filter(([, call]) => !!call.name)
			.map(([index, call]) => ({
				id: call.id || `tool_${index}`,
				name: call.name,
				arguments: call.arguments || emptyArguments,
			}));
	}
}
