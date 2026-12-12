// Run: bun packages/logician/src/tui/__tests__/benchmark-transcript-updates.ts
// Isolates current-turn selection and setTurns work, without terminal painting.
import type { SessionState, Turn } from "../../persistence/index.ts";
import { selectCurrentTurn } from "../../transcript/selectors.ts";
import { TranscriptDisplay } from "../rendering/transcript/display.ts";
import { initTheme } from "../terminal/theme.ts";

initTheme("dark");
const repetitions = 15;
const batch = 500;
let sink: unknown;
function measure(run: () => void) {
	for (let i = 0; i < 100; i++) run();
	const samples: number[] = [];
	for (let i = 0; i < repetitions; i++) {
		const start = performance.now();
		for (let j = 0; j < batch; j++) run();
		samples.push(((performance.now() - start) * 1_000) / batch);
	}
	samples.sort((a, b) => a - b);
	return {
		p50us: Number(samples[7].toFixed(3)),
		p95us: Number(samples[14].toFixed(3)),
	};
}
const results = [];
for (const size of [10, 1000, 10000]) {
	const turns: Turn[] = Array.from({ length: size }, (_, i) => ({
		id: `turn-${i}`,
		userMessage: null,
		assistantMessage: null,
		isComplete: true,
	}));
	const state: SessionState = {
		turns,
		currentTurnId: turns.at(-1)?.id ?? null,
		thinkingDisplayMode: "expanded",
		thinkingLevel: "off",
	};
	results.push({
		kind: "current turn lookup",
		turns: size,
		before: measure(() => {
			sink = state.turns.find(t => t.id === state.currentTurnId);
		}),
		after: measure(() => {
			sink = selectCurrentTurn(state);
		}),
	});
}
for (const chunks of [10, 100, 1000]) {
	const turn: Turn = {
		id: "stream",
		contentRevision: 1,
		userMessage: null,
		isComplete: false,
		assistantMessage: {
			type: "assistant",
			isComplete: false,
			chunks: Array.from({ length: chunks }, (_, seq) => ({
				seq,
				type: "content",
				contentText: `chunk ${seq} ${"text ".repeat(20)}`,
				isComplete: true,
			})),
		},
	};
	const legacy: Turn = { ...turn, contentRevision: undefined };
	const oldDisplay = new TranscriptDisplay();
	const display = new TranscriptDisplay();
	results.push({
		kind: "setTurns per update",
		chunks,
		before: measure(() => oldDisplay.setTurns([legacy])),
		after: measure(() => display.setTurns([turn])),
	});
}
console.log(
	JSON.stringify(
		{
			runtime: `Bun ${Bun.version}`,
			mode: "source; 100 warmup calls; 15 batches of 500; microseconds per call",
			results,
			sinkUsed: Boolean(sink),
		},
		null,
		2,
	),
);
