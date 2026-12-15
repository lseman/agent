import {
	compactToFit,
	estimateCompactionTokens,
} from "../../context/compaction/engine/index.ts";
import type { CompactableMessage, Message } from "../../contracts/messages.ts";
import type { AgentLoopConfig } from "../config.ts";
import { runCancellableHook } from "../hooks.ts";

/** Hosts can own compaction; direct kernel callers still receive native hooks. */
export async function compactLoopContext(
	config: Pick<AgentLoopConfig, "compactContext" | "hooks" | "signal">,
	messages: CompactableMessage[],
	options: Parameters<typeof compactToFit>[1],
): ReturnType<typeof compactToFit> {
	const tokensBefore = estimateCompactionTokens(messages);
	const unchanged = {
		messages,
		tokensBefore,
		tokensAfter: tokensBefore,
		changed: false,
	};
	if (config.compactContext) {
		const result = await runCancellableHook(
			"host context compaction",
			config.signal,
			signal =>
				config.compactContext?.(
					messages,
					{ ...options, requireReduction: true },
					signal,
				),
		);
		return result && result.tokensAfter < result.tokensBefore
			? result
			: unchanged;
	}
	const before = config.hooks?.beforeCompact
		? await runCancellableHook("before compact", config.signal, hookSignal =>
				config.hooks?.beforeCompact?.(
					{ messages: messages as Message[], tokensBefore, reason: "auto" },
					hookSignal,
				),
			)
		: undefined;
	if (config.signal?.aborted || before?.cancel)
		return {
			messages,
			tokensBefore,
			tokensAfter: tokensBefore,
			changed: false,
		};
	const summary = before?.summary;
	return compactToFit(messages, {
		...options,
		requireReduction: true,
		...(summary !== undefined ? { summarize: async () => summary } : {}),
	});
}
