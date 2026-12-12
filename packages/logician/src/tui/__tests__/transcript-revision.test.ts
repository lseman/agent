import { expect, test } from "bun:test";
import { Transcript, type Turn } from "../../persistence/index.ts";
import { TranscriptDisplay } from "../rendering/transcript/display.ts";
import { turnContentRevision } from "../rendering/transcript/revision.ts";
import { initTheme } from "../terminal/theme.ts";

initTheme("dark");
function makeTurn(): Turn & {
	assistantMessage: NonNullable<Turn["assistantMessage"]>;
} {
	return {
		id: "revision",
		userMessage: null,
		isComplete: false,
		assistantMessage: {
			type: "assistant",
			isComplete: false,
			chunks: [
				{
					seq: 0,
					type: "content",
					contentText: `alpha ${"same suffix ".repeat(8)}`,
					isComplete: false,
				},
			],
		},
	};
}
test("managed revisions invalidate same-length edits with identical suffixes", () => {
	const turn = makeTurn();
	turn.contentRevision = 1;
	const display = new TranscriptDisplay();
	display.setTurns([turn]);
	const before = display.render(100).join("\n");
	turn.assistantMessage.chunks[0].contentText = (
		turn.assistantMessage.chunks[0].contentText ?? ""
	).replace("alpha", "omega");
	turn.contentRevision++;
	display.setTurns([turn]);
	const after = display.render(100).join("\n");
	expect(before).toContain("alpha");
	expect(after).toContain("omega");
	expect(after).not.toContain("alpha");
});
test("managed fingerprint does not traverse chunk content", () => {
	const turn = makeTurn();
	turn.contentRevision = 4;
	Object.defineProperty(turn, "assistantMessage", {
		get() {
			throw new Error("chunk traversal");
		},
	});
	expect(turnContentRevision(turn)).toBe("revision/4");
});
test("legacy turns without revisions still detect streamed text changes", () => {
	const turn = makeTurn();
	const before = turnContentRevision(turn);
	turn.assistantMessage.chunks[0].contentText += " streamed";
	expect(turnContentRevision(turn)).not.toBe(before);
});
test("restored revisions stay monotonic on the first new streamed mutation", () => {
	const transcript = new Transcript();
	const turn = makeTurn();
	turn.contentRevision = 500;
	transcript.loadTurns([turn]);
	transcript.handleEvent({ type: "turn_start", turnId: "resumed" });
	const before = turn.contentRevision;
	transcript.handleEvent({ type: "token", token: " new" });
	expect(turn.contentRevision).toBeGreaterThan(before);
	expect(turn.assistantMessage.chunks[0].contentText).toEndWith(" new");
});
