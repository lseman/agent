import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

test("tmux hyperlink discovery leaves rendering responsive and refreshes cached turns", () => {
	if (process.platform === "win32") return;
	const directory = mkdtempSync(path.join(tmpdir(), "logician-tmux-links-"));
	try {
		const tmux = path.join(directory, "tmux");
		writeFileSync(
			tmux,
			'#!/bin/sh\nwhile [ ! -f "$0.release" ]; do /bin/sleep 0.01; done\nprintf "RGB,hyperlinks\\n"\n',
		);
		chmodSync(tmux, 0o700);
		const entry = path.join(directory, "probe.ts");
		const modulePath = (relative: string) =>
			JSON.stringify(path.resolve(import.meta.dirname, relative));
		writeFileSync(
			entry,
			`
import { writeFileSync } from "node:fs";
import { supportsHyperlinks, onHyperlinkSupportChange } from ${modulePath("../terminal/hyperlinks.ts")};
import { TranscriptDisplay } from ${modulePath("../rendering/transcript/display.ts")};
import { initTheme } from ${modulePath("../terminal/theme.ts")};
initTheme("dark");
const display = new TranscriptDisplay();
display.setTurns([{id:"test",contentRevision:1,userMessage:null,isComplete:true,assistantMessage:{type:"assistant",isComplete:true,chunks:[{seq:0,type:"content",contentText:"[example](https://example.com)",isComplete:true}]}}]);
let disposedCalls = 0;
const dispose = onHyperlinkSupportChange(() => disposedCalls++);
dispose();
let callbacks = 0;
const ready = new Promise<void>(resolve => onHyperlinkSupportChange(() => { callbacks++; display.invalidate(); resolve(); }));
const initial = supportsHyperlinks();
const before = display.render(100).join("\\n");
let timerSawSupport = true;
setTimeout(() => { timerSawSupport = supportsHyperlinks(); writeFileSync(${JSON.stringify(`${tmux}.release`)}, ""); }, 10);
await ready;
const after = display.render(100).join("\\n");
console.log(JSON.stringify({ initial, timerSawSupport, beforeLinked: before.includes("\\x1b]8;;"), afterLinked: after.includes("\\x1b]8;;"), callbacks, disposedCalls }));
`,
		);
		const output = execFileSync(process.execPath, ["run", entry], {
			env: {
				...process.env,
				PATH: directory,
				TMUX: "fixture",
				TERM: "tmux-256color",
			},
			encoding: "utf8",
			timeout: 3000,
		});
		assert.deepEqual(JSON.parse(output), {
			initial: false,
			timerSawSupport: false,
			beforeLinked: false,
			afterLinked: true,
			callbacks: 1,
			disposedCalls: 0,
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
