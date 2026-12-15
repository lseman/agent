// ── StatusBar tests ──────────────────────────────────────────────────────────

import { describe, it } from "bun:test";
import { strict as assert } from "node:assert";
import { StatusBar } from "../footer/layout.ts";
import {
	createDefaultConfig,
	DEFAULT_WIDGET_LAYOUTS,
} from "../footer/types.ts";
import { visibleWidth } from "../terminal/core.ts";
import { initTheme } from "../terminal/theme.ts";

const setupTheme = (): void => {
	try {
		initTheme("dark");
	} catch {
		// Theme already initialized.
	}
};

void describe("StatusBar", () => {
	it("renders minimal line with phase, model, context", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			phase: "ready",
			model: "claude-sonnet-4",
			contextTokens: 5000,
			contextMaxTokens: 150000,
		});
		const lines = bar.render(120);
		assert.strictEqual(lines.length, 1);
		assert.ok(lines[0].includes("READY"));
		assert.ok(lines[0].includes("claude-sonnet-4"));
	});

	it("shows MCP server count when set", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			phase: "ready",
			model: "test",
			contextTokens: 0,
			contextMaxTokens: 100000,
			mcpServerCount: 3,
		});
		const lines = bar.render(120);
		assert.ok(lines[0].includes("mcp"));
		assert.ok(lines[0].includes("3"));
	});

	it("hides the internal turn phase but shows recovery and active children", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			runPhase: "verify",
			runtimeRepair: "acceptance",
			activeSubagents: 2,
		});
		const line = bar
			.render(220)[0]
			.replace(new RegExp("\u001b\\[[0-?]*[ -/]*[@-~]", "g"), "");
		assert.doesNotMatch(line, /verify/);
		assert.match(line, /repair acceptance/);
		assert.match(line, /agents 2/);
	});

	it("does not show the redundant runtime turn indicator", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({ runPhase: "turn" });
		const line = bar
			.render(120)[0]
			.replace(new RegExp("\u001b\\[[0-?]*[ -/]*[@-~]", "g"), "");
		assert.doesNotMatch(line, /◈ turn/);
	});

	it("shows the active Python virtual environment", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			virtualEnv: "/workspace/logician/.venv",
			virtualEnvPythonVersion: "3.12.4",
		});
		const plain = bar
			.render(160)[0]
			.replace(new RegExp("\u001b\\[[0-?]*[ -/]*[@-~]", "g"), "");
		assert.ok(plain.includes(".venv · py3.12.4"));
		assert.ok(!plain.includes("venv:"));
		assert.equal(plain.split(".venv").length - 1, 1);

		bar.update({ virtualEnv: undefined });
		assert.ok(!bar.render(160)[0].includes(".venv"));
	});

	it("omits MCP section when count is zero or undefined", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			phase: "ready",
			model: "test",
			contextTokens: 0,
			contextMaxTokens: 100000,
			mcpServerCount: 0,
		});
		const lines = bar.render(120);
		assert.ok(!lines[0].toLowerCase().includes("mcp"));
	});

	it("omits MCP section when mcpServerCount is not set", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			phase: "ready",
			model: "test",
			contextTokens: 0,
			contextMaxTokens: 100000,
		});
		const lines = bar.render(120);
		assert.ok(!lines[0].toLowerCase().includes("mcp"));
	});

	it("shows the resolved execution profile", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			phase: "ready",
			model: "test",
			contextTokens: 0,
			contextMaxTokens: 100000,
			executionProfile: "minimal",
		});
		const plain = bar
			.render(160)[0]
			.replace(new RegExp("\u001b\\[[0-?]*[ -/]*[@-~]", "g"), "");
		assert.ok(plain.includes("exec: minimal"));
	});

	it("renders the selected act/plan workflow", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			phase: "ready",
			model: "test",
			contextTokens: 0,
			contextMaxTokens: 100000,
			workflowMode: "act",
		});
		const plain = () =>
			bar
				.render(160)[0]
				.replace(new RegExp("\u001b\\[[0-?]*[ -/]*[@-~]", "g"), "");
		assert.match(plain(), /\bact\b/);
		bar.update({ workflowMode: "plan" });
		assert.match(plain(), /\bplan\b/);
	});

	it("drops optional sections on narrow terminals", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			phase: "ready",
			model: "claude-sonnet-4",
			contextTokens: 5000,
			contextMaxTokens: 150000,
			mcpServerCount: 3,
			branch: "main",
			cacheReadTokens: 12000,
		});
		const lines = bar.render(40);
		assert.ok(lines[0].includes("READY"));
		// Narrow terminal should drop optional sections; visible width fits.
		assert.ok(visibleWidth(lines[0]) <= 40);
	});

	it("shows git indicators when present", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			phase: "ready",
			model: "test",
			contextTokens: 0,
			contextMaxTokens: 100000,
			branch: "feature",
			gitModified: 2,
			gitStaged: 1,
			gitUntracked: 3,
		});
		const lines = bar.render(120);
		assert.ok(lines[0].includes("feature"));
		assert.ok(lines[0].includes("*2"));
		assert.ok(lines[0].includes("+1"));
		assert.ok(lines[0].includes("?3"));
	});

	it("shows thinking level", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			phase: "ready",
			model: "test",
			contextTokens: 0,
			contextMaxTokens: 100000,
			thinkingLevel: "high",
		});
		const lines = bar.render(120);
		assert.ok(lines[0].includes("think:"));
		assert.ok(lines[0].includes("HIGH"));
	});

	it("omits idle reasoning and provider defaults", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			phase: "ready",
			model: "test",
			contextTokens: 0,
			contextMaxTokens: 100000,
			thinkingLevel: "off",
		});
		const lines = bar.render(120);
		assert.ok(!lines[0].includes("think:"));
		assert.ok(!lines[0].includes("PROVIDER"));
	});

	it("shows inference mode", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			phase: "ready",
			model: "test",
			contextTokens: 0,
			contextMaxTokens: 100000,
			inferenceMode: "thinking-general",
		});
		const lines = bar.render(120);
		const plain = lines[0].replace(
			new RegExp("\u001b\\[[0-?]*[ -/]*[@-~]", "g"),
			"",
		);
		assert.ok(plain.includes("THINK GEN") || plain.includes("mode:"));
	});

	it("does not include a built-in reasoner widget", () => {
		assert.equal("reasoner" in createDefaultConfig().widgets, false);
	});

	it("shows cache read tokens", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			phase: "ready",
			model: "test",
			contextTokens: 0,
			contextMaxTokens: 100000,
			cacheReadTokens: 12400,
		});
		const lines = bar.render(120);
		assert.ok(lines[0].includes("cache read:"));
		assert.ok(lines[0].includes("12.4k"));
	});

	it("shows goal when present", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			phase: "ready",
			model: "test",
			contextTokens: 0,
			contextMaxTokens: 100000,
			goalCondition: "Fix the bug",
			goalTurnCount: 5,
			goalElapsed: 120,
		});
		const lines = bar.render(120);
		assert.ok(lines[0].includes("Fix the bug"));
		assert.ok(lines[0].includes("5 turns"));
		assert.ok(lines[0].includes("2m0s"));
	});

	it("updates on tick animation", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			phase: "streaming",
			model: "test",
			contextTokens: 0,
			contextMaxTokens: 100000,
		});
		const lines1 = bar.render(80);
		bar.setTick(4);
		const lines2 = bar.render(80);
		assert.ok(lines1[0] !== lines2[0]);
	});

	it("invalidates cache on update", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			phase: "ready",
			model: "test",
			contextTokens: 0,
			contextMaxTokens: 100000,
		});
		const lines1 = bar.render(80);
		bar.update({
			phase: "thinking",
			model: "test2",
			contextTokens: 1000,
			contextMaxTokens: 100000,
		});
		const lines2 = bar.render(80);
		assert.ok(lines1[0] !== lines2[0]);
	});

	it("keeps its render cache when an update does not change any value", () => {
		const bar = new StatusBar(createDefaultConfig());
		bar.update({ phase: "streaming" });
		const first = bar.render(100);

		bar.update({ phase: "streaming" });

		assert.equal(bar.render(100), first);
	});

	it("starts and stops animation timer", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			phase: "streaming",
			model: "test",
			contextTokens: 0,
			contextMaxTokens: 100000,
		});
		bar.startAnimation();
		assert.ok(bar.timer !== null);
		bar.stopAnimation();
		assert.ok(bar.timer === null);
	});

	it("renders empty line when not visible", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		const lines = bar.render(80);
		assert.strictEqual(lines.length, 1);
	});

	it("renders context meter bar", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			phase: "ready",
			model: "test",
			contextTokens: 75000,
			contextMaxTokens: 150000,
		});
		const lines = bar.render(120);
		assert.ok(lines[0].includes("ctx"));
		assert.ok(lines[0].includes("50.0%"));
	});

	it("colors context meter red at high usage", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			phase: "ready",
			model: "test",
			contextTokens: 140000,
			contextMaxTokens: 150000,
		});
		const lines = bar.render(120);
		assert.ok(lines[0].includes("93.3%"));
	});

	it("shows token flow with prompt and completion tokens", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			phase: "ready",
			model: "test",
			contextTokens: 5000,
			contextMaxTokens: 150000,
			promptTokens: 4800,
			completionTokens: 200,
		});
		const lines = bar.render(160);
		const plain = lines[0].replace(
			new RegExp("\u001b\\[[0-?]*[ -/]*[@-~]", "g"),
			"",
		);
		assert.ok(plain.includes("↑"));
		assert.ok(plain.includes("↓"));
		assert.ok(plain.includes("4.8k"));
		assert.ok(plain.includes("200"));
	});

	it("shows partial token flow when only prompt tokens present", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			phase: "ready",
			model: "test",
			contextTokens: 5000,
			contextMaxTokens: 150000,
			promptTokens: 4800,
		});
		const lines = bar.render(160);
		const plain = lines[0].replace(
			new RegExp("\u001b\\[[0-?]*[ -/]*[@-~]", "g"),
			"",
		);
		assert.ok(plain.includes("↑"));
		assert.ok(plain.includes("–"));
	});

	it("omits token flow when neither token count is set", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({
			phase: "ready",
			model: "test",
			contextTokens: 5000,
			contextMaxTokens: 150000,
		});
		const lines = bar.render(120);
		const plain = lines[0].replace(
			new RegExp("\u001b\\[[0-?]*[ -/]*[@-~]", "g"),
			"",
		);
		assert.ok(!plain.includes("↑"));
		assert.ok(!plain.includes("↓"));
	});

	it("preserves legacy phase markers", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.update({ phase: "approval" });
		assert.ok(bar.render(80)[0].includes("◆ APPROVAL"));
		bar.update({ phase: "error" });
		assert.ok(bar.render(80)[0].includes("× ERROR"));
		bar.update({ phase: "verifying" });
		assert.ok(bar.render(80)[0].includes("⠋ VERIFYING"));
	});

	it("keeps configured rows separate when returning a cached render", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		const config = createDefaultConfig();
		config.rows = 2;
		config.widgets.legroom = {
			enabled: true,
			row: 1,
			position: 0,
			align: "left",
			fill: "none",
		};
		bar.setConfig(config);
		bar.update({ legroomEnabled: true });
		assert.strictEqual(bar.render(160).length, 2);
		assert.strictEqual(bar.render(160).length, 2);
	});

	it("supports widgets configured on a third footer row", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		const config = createDefaultConfig();
		config.rows = 3;
		config.widgets.commit = {
			enabled: true,
			row: 2,
			position: 0,
			align: "left",
			fill: "none",
		};
		bar.setConfig(config);
		bar.update({ gitCommit: "deadbeef" });
		const lines = bar.render(160);
		assert.strictEqual(lines.length, 3);
		assert.ok(lines[2].includes("deadbeef"));
	});

	it("renders commit, ahead/behind, and line diff widgets", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		const config = createDefaultConfig();
		config.rows = 2;
		for (const [position, id] of [
			"git-diff-added",
			"git-diff-removed",
			"git-status",
			"commit",
		].entries()) {
			config.widgets[id] = {
				enabled: true,
				row: 1,
				position,
				align: "left",
				fill: "none",
			};
		}
		bar.setConfig(config);
		bar.update({
			gitCommit: "cafebabe",
			gitAhead: 2,
			gitBehind: 1,
			gitModified: 1,
			gitAddedLines: 12,
			gitRemovedLines: 4,
		});
		const second = bar.render(160)[1];
		assert.ok(second.includes("cafebabe"));
		assert.ok(second.includes("↑2"));
		assert.ok(second.includes("↓1"));
		assert.ok(second.includes("+12"));
		assert.ok(second.includes("-4"));
	});
});

void describe("configurable footer widgets", () => {
	const emptyConfig = () => {
		const config = createDefaultConfig();
		for (const id of Object.keys(DEFAULT_WIDGET_LAYOUTS)) {
			config.widgets[id] = {
				...DEFAULT_WIDGET_LAYOUTS[id as keyof typeof DEFAULT_WIDGET_LAYOUTS],
				enabled: false,
			};
		}
		return config;
	};

	it("positions contributed widgets in left, middle, and right groups", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.setConfig(emptyConfig());
		bar.upsertWidget({
			id: "test.left",
			text: "LEFT",
			layout: { row: 0, align: "left" },
		});
		bar.upsertWidget({
			id: "test.middle",
			text: "MIDDLE",
			layout: { row: 0, align: "middle" },
		});
		bar.upsertWidget({
			id: "test.right",
			text: "RIGHT",
			layout: { row: 0, align: "right" },
		});
		const line = bar
			.render(50)[0]
			.replace(new RegExp("\u001b\\[[0-?]*[ -/]*[@-~]", "g"), "");
		assert.ok(line.startsWith("LEFT"));
		assert.ok(line.indexOf("MIDDLE") >= 20 && line.indexOf("MIDDLE") <= 24);
		assert.ok(line.endsWith("RIGHT"));
	});

	it("applies icons, style overrides, minimum width, and grow fill", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.setConfig(emptyConfig());
		bar.upsertWidget({
			id: "test.grow",
			text: "build",
			icon: "!",
			layout: { row: 0, align: "left", fill: "grow", minWidth: 12 },
			style: { iconColor: "warning", textColor: "error" },
		});
		bar.upsertWidget({
			id: "test.edge",
			text: "END",
			layout: { row: 0, align: "right" },
		});
		const line = bar.render(40)[0];
		const plain = line.replace(
			new RegExp("\u001b\\[[0-?]*[ -/]*[@-~]", "g"),
			"",
		);
		assert.ok(plain.startsWith("! build"));
		assert.ok(plain.endsWith("END"));
		assert.strictEqual(visibleWidth(line), 40);
		assert.ok(line.includes("\x1b["));
	});

	it("sanitizes and removes contributed widget snapshots", () => {
		setupTheme();
		const bar = new StatusBar(createDefaultConfig());
		bar.setConfig(emptyConfig());
		bar.upsertWidget({
			id: "test.safe",
			text: "safe\x1b[2J\ntext",
			layout: { row: 0 },
		});
		const rendered = bar.render(80)[0];
		assert.ok(rendered.includes("safe text"));
		assert.ok(!rendered.includes("\x1b[2J"));
		assert.strictEqual(bar.removeWidget("test.safe"), true);
		assert.ok(!bar.render(80)[0].includes("safe text"));
	});
});

it("repaints the same footer after switching themes without resizing", () => {
	setupTheme();
	const bar = new StatusBar(createDefaultConfig());
	const dark = bar.render(100);
	try {
		initTheme("light");
		const light = bar.render(100);
		assert.notDeepEqual(light, dark);
		assert.equal(Bun.stripANSI(light[0]), Bun.stripANSI(dark[0]));
		assert.equal(bar.render(100), light);
	} finally {
		initTheme("dark");
	}
});

it("shows used tokens and capacity, with an honest fallback for unknown limits", () => {
	setupTheme();
	const bar = new StatusBar(createDefaultConfig());
	bar.update({ contextTokens: 45678, contextMaxTokens: 128000 });
	assert.match(
		Bun.stripANSI(bar.render(140)[0]),
		/ctx 45\.7k\/128k ━━━───── 35\.7%/,
	);
	bar.update({ contextMaxTokens: undefined });
	const line = Bun.stripANSI(bar.render(140)[0]);
	assert.match(line, /ctx 45\.7k/);
	assert.doesNotMatch(line, /%/);
});

it("keeps recovery visible ahead of long model and repository labels", () => {
	setupTheme();
	const bar = new StatusBar(createDefaultConfig());
	bar.update({
		phase: "tool",
		workflowMode: "plan",
		runtimeRetry: "2/3",
		activeSubagents: 2,
		model: "provider/very-long-model-name-with-version",
		branch: "feature/改善するための長いブランチ",
		gitStaged: 2,
		contextTokens: 45000,
		contextMaxTokens: 100000,
		thinkingLevel: "high",
	});
	assert.match(
		Bun.stripANSI(bar.render(32)[0]),
		/TOOL +plan +retry 2\/3 +ctx 45%/,
	);
	const wide = Bun.stripANSI(bar.render(220)[0]);
	assert.match(wide, /retry 2\/3 · agents 2/);
	assert.match(wide, /provider\/very-long-model-name-with-version/);
	assert.match(wide, /改善するための長いブランチ \+2/);
	for (let width = 1; width <= 220; width++) {
		assert.ok(
			visibleWidth(bar.render(width)[0]) <= width,
			`overflow at ${width}`,
		);
	}
});

it("keeps compact goal progress on a single line and restores the title with room", () => {
	setupTheme();
	const bar = new StatusBar(createDefaultConfig());
	bar.update({
		goalCondition: "Check\nreplay",
		goalTurnCount: 1,
		goalElapsed: 12,
		model: "local",
		contextTokens: 4000,
		contextMaxTokens: 8000,
	});
	assert.match(Bun.stripANSI(bar.render(48)[0]), /◎ 1 turn · 12s/);
	assert.match(
		Bun.stripANSI(bar.render(140)[0]),
		/Check replay \(1 turn, 12s\)/,
	);
});
