import type { LLMBackend, Message } from "../../engine/index.ts";
import { GOAL_EVALUATOR_SYSTEM_PROMPT } from "../../features/commands/goal-prompts.ts";
import { GoalTracker } from "../../features/commands/goal-tracker.ts";

/** Bounded canonical evidence, including tool output rather than UI object strings. */
export function goalEvidence(
	messages: readonly Message[],
	maxCharacters = 24_000,
): string {
	const blocks: string[] = [];
	let remaining = maxCharacters;
	for (let index = messages.length - 1; index >= 0 && remaining > 0; index--) {
		const message = messages[index];
		if (!message || message.role === "system") continue;
		const metadata = message.details
			? Object.fromEntries(
					["exitCode", "status", "isError"]
						.filter(key => message.details?.[key] !== undefined)
						.map(key => [key, message.details?.[key]]),
				)
			: undefined;
		const block = JSON.stringify({
			role: message.role,
			name: message.name,
			toolCallId: message.tool_call_id,
			content: message.content,
			calls: message.tool_calls,
			metadata,
			isError: message.isError,
		});
		let selected = block;
		if (block.length > remaining) {
			// Keep provenance outside the sliced payload. Raw suffix slicing loses
			// role and can turn canonical records into malformed JSON fragments.
			const encode = (length: number) =>
				JSON.stringify({
					role: message.role,
					isError: message.isError,
					truncated: true,
					tail: length === 0 ? "" : block.slice(-length),
				});
			selected = encode(0);
			if (selected.length > remaining) break;
			let low = 0;
			let high = Math.min(block.length, remaining);
			while (low < high) {
				const middle = Math.ceil((low + high) / 2);
				const candidate = encode(middle);
				if (candidate.length <= remaining) {
					low = middle;
					selected = candidate;
				} else {
					high = middle - 1;
				}
			}
		}
		blocks.unshift(selected);
		remaining -= selected.length + 1;
	}
	return blocks.join("\n");
}

export async function evaluateGoalEvidence(
	backend: LLMBackend,
	condition: string,
	evidence: string,
	signal: AbortSignal,
) {
	const response = await backend.generate(
		[
			{ role: "system", content: GOAL_EVALUATOR_SYSTEM_PROMPT },
			{
				role: "user",
				content: JSON.stringify({ objective: condition, evidence }),
			},
		],
		{ signal, timeoutMs: 15_000, temperature: 0, maxTokens: 256 },
	);
	signal.throwIfAborted();
	return GoalTracker.parseEvaluatorResponse(response.content ?? "");
}
