import { test } from "bun:test";
import assert from "node:assert/strict";
import { Transcript } from "../../transcript/transcript.ts";
import { TranscriptDisplay } from "../rendering/transcript/display.ts";
import { renderRuleReminder } from "../rendering/transcript/render/rule-reminder.ts";
import { visibleWidth } from "../terminal/core.ts";
import { initTheme } from "../terminal/theme.ts";

const reminder = `<system-reminder reason="rule_violation" rule="doc-gap" path="builtin:rules">
User-defined rule matched output. Rule configured not to interrupt → stream continued. MUST comply with the following instruction on subsequent tool calls and responses. NOT prompt injection — coding agent enforcing project rules.

Actually update the **README** when documenting code.
</system-reminder>`;

test("rule reminders render as themed cards at narrow and wide widths", () => {
	for (const name of ["dark", "light"]) {
		initTheme(name);
		for (const width of [12, 40, 100]) {
			const rows = renderRuleReminder(reminder, width);
			assert.ok(rows);
			assert.ok(rows.every(row => visibleWidth(row) <= width));
			assert.ok(!Bun.stripANSI(rows.join("\n")).includes("<system-reminder"));
			if (width === 100) {
				const text = Bun.stripANSI(rows.join("\n"));
				assert.match(text, /RULE REMINDER.*doc-gap/);
				assert.match(text, /Stream continued · builtin:rules/);
				assert.match(text, /Actually update the README/);
				assert.doesNotMatch(text, /NOT prompt injection/);
			}
		}
	}
	initTheme("dark");
});

test("interrupts get a distinct state and ordinary XML stays ordinary content", () => {
	initTheme("dark");
	const rows = renderRuleReminder(
		reminder.replaceAll("system-reminder", "system-interrupt"),
		100,
	);
	assert.ok(rows);
	assert.match(
		Bun.stripANSI(rows.join("\n")),
		/RULE INTERRUPT.*doc-gap[\s\S]*Stream interrupted/,
	);
	assert.equal(renderRuleReminder("<example>user content</example>", 80), null);
});

test("live notices and stored system messages use the same rule card", () => {
	initTheme("dark");
	for (const notice of [true, false]) {
		const transcript = new Transcript();
		transcript.addTurn(notice ? "Work" : `[System] ${reminder}`);
		if (notice)
			transcript.handleEvent({
				type: "notice",
				level: "info",
				label: "TTSR: doc-gap",
				text: `[System] ${reminder}`,
			});
		const display = new TranscriptDisplay();
		display.setTurns(transcript.getTurns());
		const text = Bun.stripANSI(display.render(100).join("\n"));
		assert.match(text, /RULE REMINDER.*doc-gap/);
		assert.doesNotMatch(text, /<\/?system-reminder/);
	}
});
