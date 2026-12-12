import type { Turn } from "../../packages/logician/src/transcript/transcript.ts";
import { InputBar } from "../../packages/logician/src/tui/input/input-bar.ts";
import { Flex } from "../../packages/logician/src/tui/rendering/flex.ts";
import { ScrollView } from "../../packages/logician/src/tui/rendering/scroll-view.ts";
import { TranscriptDisplay } from "../../packages/logician/src/tui/rendering/transcript/display.ts";
import { StatusBar } from "../../packages/logician/src/tui/status/status-bar.ts";
import { Container, TUI } from "../../packages/logician/src/tui/terminal/core.ts";
import { initTheme } from "../../packages/logician/src/tui/terminal/theme.ts";

initTheme("dark");
const count = Number(process.argv[2]);
if (!Number.isSafeInteger(count) || count < 0 || count > 2500)
	throw new Error("Expected transcript size from 0 to 2500");
if (process.stdout.columns !== 120 || process.stdout.rows !== 40)
	throw new Error("Expected a 120x40 PTY");
const turns: Turn[] = Array.from({ length: count }, (_, index) => ({
	id: `turn-${index}`,
	isComplete: true,
	userMessage: {
		type: "user",
		content: `Task ${index}: inspect this implementation.`,
	},
	assistantMessage: {
		type: "assistant",
		isComplete: true,
		chunks: Array.from({ length: 4 }, (_, seq) => ({
			seq,
			type: "content",
			contentText:
				`Turn ${index} chunk ${seq}: ` +
				"Inspect the function and validate its output. ".repeat(35),
			isComplete: true,
		})),
	},
}));
const transcript = new TranscriptDisplay({
	thinkingMode: "collapsed",
	maxTurns: Infinity,
	maxRenderedLines: Infinity,
});
transcript.setTurns(turns);
const scroll = new ScrollView(transcript, {
	follow: "end",
	primary: true,
	overscroll: "chain",
	scrollbar: "always",
});
transcript.setScrollView(scroll);
const input = new InputBar();
const dock = new Container();
dock.addChild(input);
dock.addChild(new StatusBar());
const root = new Flex([
	{ component: scroll, basis: 0, grow: 1, shrink: 1, minSize: 1 },
	{ component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
]);
const tui = new TUI(process.stdout);
tui.setLayoutRoot(root);
tui.setScrollableComponent(scroll);
tui.setInputBarComponent(input);
tui.setFocus(input);
let sequence = 0,
	acknowledged = -1;
input.onChange = () => {
	sequence++;
};
tui.setOnRenderEnd(() => {
	if (sequence <= acknowledged) return;
	if (input.valueText !== (sequence % 2 ? "a" : ""))
		throw new Error(`Unexpected input state at ${sequence}`);
	process.stdout.write(`\x1b]777;resource-probe;${sequence}\x07`);
	acknowledged = sequence;
});
tui.start();
