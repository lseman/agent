import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Minimal dark theme that satisfies the TUI's initTheme() requirement.
const DARK_THEME_JSON = JSON.stringify({
	name: "dark",
	vars: {
		cyan: "#00d7ff",
		blue: "#5f87ff",
		green: "#b5bd68",
		red: "#cc6666",
		yellow: "#ffff00",
		text: "#d4d4d4",
		gray: "#808080",
		dimGray: "#666666",
		darkGray: "#505050",
		accent: "#8abeb7",
	},
	colors: {
		accent: "accent",
		border: "blue",
		borderMuted: "darkGray",
		success: "green",
		error: "red",
		warning: "yellow",
		muted: "gray",
		dim: "dimGray",
		text: "text",
		userText: "text",
		assistantText: "text",
		systemText: "text",
		mdHeading: "#f0c674",
		mdCode: "accent",
		mdCodeBlock: "green",
		mdCodeBlockBg: "#1e1e24",
		mdCodeBlockBorder: "gray",
		mdLink: "#81a2be",
		mdQuote: "gray",
		mdListBullet: "accent",
		toolTitle: "text",
		toolRunning: "#f0c674",
		toolSuccess: "green",
		toolError: "red",
		toolStreaming: "#f0c674",
		toolOutput: "gray",
		thinkingText: "gray",
		separator: "gray",
		prompt: "green",
		inputText: "text",
		phaseReady: "green",
		phaseThinking: "#81a2be",
		phaseTool: "#f0c674",
		phaseError: "red",
		phaseStreaming: "#f0c674",
		phaseCompacting: "#81a2be",
		phaseBranching: "#81a2be",
		contextGood: "green",
		contextWarning: "yellow",
		contextCritical: "red",
		levelOff: "#505050",
		levelLow: "#6e6e6e",
		levelMedium: "#5f87af",
		levelHigh: "#5f87af",
		levelXhigh: "#81a2be",
		diffAdded: "green",
		diffRemoved: "red",
		diffContext: "gray",
		diffHunk: "#f0c674",
		diffMeta: "gray",
		terminalOutput: "text",
		memoryTag: "#81a2be",
		memoryId: "#81a2be",
		memoryContent: "text",
		memoryCount: "#81a2be",
		pluginStartup: "green",
		bashMode: "blue",
		pythonMode: "yellow",
		header: "accent",
		active: "accent",
		selected: "#3a3a4a",
		inputPlaceholder: "dimGray",
		jsonKey: "#81a2be",
		jsonKeyword: "#c678dd",
		jsonNumber: "#b5bd68",
		jsonString: "#abb2bf",
		jsonPunctuation: "#808080",
	},
});

import { InputBar } from "../input/input-bar.ts";
import {
	type Component,
	normalizeKeyboardInput,
	TUI,
	visibleWidth,
} from "../terminal/core.ts";
import { runInPty, screenFromPtyResult } from "../testing/pty-harness.ts";

const repoRoot = path.resolve(import.meta.dirname, "../../../../..");
const bun = process.execPath;
const entry = path.join(
	repoRoot,
	"packages",
	"logician",
	"src",
	"cli",
	"index.ts",
);

for (const mouse of ["", "0", "1"]) {
	void test(`terminal mouse capture defaults on and supports opt-out (LOGICIAN_MOUSE=${mouse || "unset"})`, async () => {
		const home = mkdtempSync(path.join(tmpdir(), "logician-pty-selection-"));
		const result = await runInPty({
			command: bun,
			args: ["run", entry],
			cwd: repoRoot,
			env: {
				HOME: home,
				TERM: "xterm-256color",
				LOGICIAN_TRUST: "always",
				LOGICIAN_MCP: "0",
				LOGICIAN_HOOKS: "0",
				LOGICIAN_MODEL: "test-model",
				LOGICIAN_MOUSE: mouse,
			},
			actions: [{ afterMs: 800, send: "\x03" }],
			timeoutMs: 4_000,
			columns: 120,
			rows: 32,
		});
		assert.equal(result.exitCode, 0);
		assert.match(screenFromPtyResult(result, 120, 32).text(), /READY/);
		for (const mode of [1000, 1002, 1003, 1006]) {
			const enabled = result.output.includes(`\x1b[?${mode}h`);
			assert.equal(enabled, mouse !== "0" && (mode === 1002 || mode === 1006));
		}
		if (mouse !== "0") {
			assert.ok(result.output.includes("\x1b[?1002l\x1b[?1000l"));
			assert.ok(result.output.includes("\x1b[?1006l"));
		}
	});
}

void test("slash autocomplete allows continued typing and backspace", async () => {
	const home = mkdtempSync(path.join(tmpdir(), "logician-pty-slash-"));
	const result = await runInPty({
		command: bun,
		args: ["run", entry],
		cwd: repoRoot,
		env: {
			HOME: home,
			TERM: "xterm-256color",
			LOGICIAN_TRUST: "always",
			LOGICIAN_MCP: "0",
			LOGICIAN_HOOKS: "0",
			LOGICIAN_MODEL: "test-model",
		},
		actions: [
			{ afterMs: 500, send: "/" },
			{ afterMs: 150, send: "t" },
			{ afterMs: 150, send: "h" },
			{ afterMs: 150, send: "e" },
			{ afterMs: 150, send: "m" },
			{ afterMs: 150, send: "\x7f" },
			{ afterMs: 150, send: "m" },
			{ afterMs: 150, send: "e" },
		],
		timeoutMs: 2_000,
		columns: 120,
		rows: 32,
	});
	const screen = screenFromPtyResult(result, 120, 32).text();
	assert.match(screen, /› \/theme/);
	assert.doesNotMatch(result.output, /TypeError|TUI render error/);
});

void test("raw Ctrl+C exits an idle TUI", async () => {
	const home = mkdtempSync(path.join(tmpdir(), "logician-pty-interrupt-"));
	const themeDir = path.join(home, ".logician", "themes");
	mkdirSync(themeDir, { recursive: true });
	writeFileSync(path.join(themeDir, "dark.json"), DARK_THEME_JSON);
	const result = await runInPty({
		command: bun,
		args: ["run", entry],
		cwd: repoRoot,
		env: {
			HOME: home,
			TERM: "xterm-256color",
			LOGICIAN_TRUST: "always",
			LOGICIAN_MCP: "0",
			LOGICIAN_HOOKS: "0",
			LOGICIAN_MODEL: "test-model",
		},
		actions: [{ afterMs: 500, send: "\x03" }],
		timeoutMs: 4_000,
		columns: 120,
		rows: 32,
	});

	assert.equal(result.exitCode, 0);
});

void test("TUI starts in a real terminal and Ctrl+M opens mode selection", async () => {
	const home = mkdtempSync(path.join(tmpdir(), "logician-pty-home-"));
	const themeDir = path.join(home, ".logician", "themes");
	mkdirSync(themeDir, { recursive: true });
	writeFileSync(path.join(themeDir, "dark.json"), DARK_THEME_JSON);
	const result = await runInPty({
		command: bun,
		args: ["run", entry],
		cwd: repoRoot,
		env: {
			HOME: home,
			TERM: "xterm-256color",
			LOGICIAN_TRUST: "always",
			LOGICIAN_MCP: "0",
			LOGICIAN_HOOKS: "0",
			LOGICIAN_MODEL: "test-model",
		},
		actions: [{ afterMs: 300, send: "\x1b[109;5u" }],
		timeoutMs: 4_000,
		columns: 120,
		rows: 32,
	});
	const screen = screenFromPtyResult(result, 120, 32).text();
	assert.match(screen, /› Ask Logician/);
	assert.match(screen, /Inference Mode \(10\)/);
	assert.match(screen, /● READY/);
	assert.doesNotMatch(result.output, /TypeError|TUI render error/);
});

void test("startup applies inference preferences without rewriting settings", async () => {
	const home = mkdtempSync(path.join(tmpdir(), "logician-pty-settings-"));
	const settingsDir = path.join(home, ".logician");
	const themeDir = path.join(settingsDir, "themes");
	mkdirSync(themeDir, { recursive: true });
	writeFileSync(path.join(themeDir, "dark.json"), DARK_THEME_JSON);
	const settingsPath = path.join(settingsDir, "settings.json");
	const original = `${JSON.stringify(
		{
			theme: "dark",
			thinkingLevel: "high",
			inferenceMode: "thinking-coding",
			customPreference: { preserve: true },
		},
		null,
		2,
	)}\n`;
	writeFileSync(settingsPath, original);

	await runInPty({
		command: bun,
		args: ["run", entry],
		cwd: repoRoot,
		env: {
			HOME: home,
			TERM: "xterm-256color",
			LOGICIAN_TRUST: "always",
			LOGICIAN_MCP: "0",
			LOGICIAN_HOOKS: "0",
			LOGICIAN_MODEL: "test-model",
		},
		actions: [],
		timeoutMs: 1_000,
		columns: 120,
		rows: 32,
	});

	assert.equal(readFileSync(settingsPath, "utf8"), original);
});

void test("Kitty Ctrl+O and Ctrl+C reports reach legacy TUI keybindings", () => {
	assert.equal(normalizeKeyboardInput("\x1b[27u"), "\x1b");
	assert.equal(normalizeKeyboardInput("\x1b[27;1u"), "\x1b");
	assert.equal(normalizeKeyboardInput("\x1b[111;5u"), "\x0f");
	assert.equal(normalizeKeyboardInput("\x1b[99;5u"), "\x03");
	assert.equal(normalizeKeyboardInput("\x1b[116;6u"), "\x14");
	assert.equal(
		normalizeKeyboardInput("\x1b[105;5u"),
		"\x1b[105;5u",
		"Ctrl+I must remain distinct from Tab",
	);
	assert.equal(
		normalizeKeyboardInput("\x1b[109;5u"),
		"\x1b[109;5u",
		"Ctrl+M must remain distinct from Enter",
	);

	const input = new InputBar();
	let cancelled = 0;
	input.onCancel = () => {
		cancelled++;
	};
	input.valueText = "draft message";
	input.handleInput(normalizeKeyboardInput("\x1b[99;5u"));
	assert.equal(input.valueText, "");
	assert.equal(cancelled, 1);
});

void test("Ctrl+I changes and persists the execution profile", async () => {
	const home = mkdtempSync(path.join(tmpdir(), "logician-pty-home-"));
	const themeDir = path.join(home, ".logician", "themes");
	mkdirSync(themeDir, { recursive: true });
	writeFileSync(path.join(themeDir, "dark.json"), DARK_THEME_JSON);
	const result = await runInPty({
		command: bun,
		args: ["run", entry],
		cwd: repoRoot,
		env: {
			HOME: home,
			TERM: "xterm-256color",
			LOGICIAN_TRUST: "always",
			LOGICIAN_MCP: "0",
			LOGICIAN_HOOKS: "0",
			LOGICIAN_MODEL: "test-model",
			LOGICIAN_PERSIST_CONFIG: "1",
		},
		actions: [{ afterMs: 500, send: "\x1b[105;5u" }],
		timeoutMs: 4_000,
		columns: 140,
		rows: 32,
	});
	const screen = screenFromPtyResult(result, 140, 32).text();
	const settings = JSON.parse(
		readFileSync(path.join(home, ".logician", "settings.json"), "utf8"),
	) as { executionProfile?: string };

	assert.match(screen, /Execution mode: auto|exec: auto/);
	assert.equal(settings.executionProfile, "autonomous");
	assert.doesNotMatch(result.output, /TUI render error/);
});

void test("command help renders usage and examples in the real TUI", async () => {
	const home = mkdtempSync(path.join(tmpdir(), "logician-help-home-"));
	const themeDir = path.join(home, ".logician", "themes");
	mkdirSync(themeDir, { recursive: true });
	writeFileSync(path.join(themeDir, "dark.json"), DARK_THEME_JSON);
	const result = await runInPty({
		command: bun,
		args: ["run", entry],
		cwd: repoRoot,
		env: {
			HOME: home,
			TERM: "xterm-256color",
			LOGICIAN_TRUST: "always",
			LOGICIAN_MCP: "0",
			LOGICIAN_HOOKS: "0",
			LOGICIAN_MODEL: "test-model",
		},
		actions: [{ afterMs: 700, send: "/help /theme\r" }],
		timeoutMs: 3_000,
		columns: 140,
		rows: 48,
	});
	const screen = screenFromPtyResult(result, 140, 48).text();
	assert.match(screen, /Subcommands: list, dark, github-dark, light/);
	assert.match(screen, /Examples:/);
	assert.match(screen, /\/theme dark/);
	assert.doesNotMatch(result.output, /TUI render error/);
});

void test("Ctrl+P changes and persists act/plan mode", async () => {
	const home = mkdtempSync(path.join(tmpdir(), "logician-pty-home-"));
	const themeDir = path.join(home, ".logician", "themes");
	mkdirSync(themeDir, { recursive: true });
	writeFileSync(path.join(themeDir, "dark.json"), DARK_THEME_JSON);
	const result = await runInPty({
		command: bun,
		args: ["run", entry],
		cwd: repoRoot,
		env: {
			HOME: home,
			TERM: "xterm-256color",
			LOGICIAN_TRUST: "always",
			LOGICIAN_MCP: "0",
			LOGICIAN_HOOKS: "0",
			LOGICIAN_MODEL: "test-model",
			LOGICIAN_PERSIST_CONFIG: "1",
		},
		actions: [{ afterMs: 500, send: "\x10" }],
		timeoutMs: 4_000,
		columns: 140,
		rows: 32,
	});
	const screen = screenFromPtyResult(result, 140, 32).text();
	const settings = JSON.parse(
		readFileSync(path.join(home, ".logician", "settings.json"), "utf8"),
	) as { workflowMode?: string };

	assert.match(screen, /Mode: plan|\bplan\b/);
	assert.equal(settings.workflowMode, "plan");
	assert.doesNotMatch(result.output, /TUI render error/);
});

void test("Escape clears first and cancels the active turn on second press", () => {
	const input = new InputBar();
	let cancelled = 0;
	input.onCancel = () => {
		cancelled++;
	};
	input.valueText = "draft message";

	input.handleInput("\x1b");
	assert.equal(input.valueText, "");
	assert.equal(cancelled, 0);

	input.handleInput("\x1b");
	assert.equal(cancelled, 1);

	input.handleInput("x");
	input.handleInput("\x1b");
	input.handleInput("y");
	input.handleInput("\x1b");
	assert.equal(
		cancelled,
		1,
		"typing between Escape presses must disarm turn cancellation",
	);
});

void test("Escape reaches the dialog owner before the core overlay fallback", () => {
	const tui = new TUI({} as NodeJS.WriteStream);
	const dialog: Component & {
		visible: boolean;
		handleInput(data: string): { type: "close" } | null;
	} = {
		visible: true,
		render: () => [],
		handleInput: data => (data === "\x1b" ? { type: "close" } : null),
	};
	let dismissed = false;
	tui.showOverlay(dialog);
	tui.addInputListener(data => {
		const action = dialog.handleInput(data);
		if (action?.type === "close") {
			dismissed = true;
			tui.removeOverlay(dialog);
			return { consume: true };
		}
		return undefined;
	});

	(
		tui as unknown as {
			handleInput(data: string): void;
		}
	).handleInput(normalizeKeyboardInput("\x1b[27u"));

	assert.equal(dismissed, true);
	assert.equal(dialog.visible, false);
});

void test("raw interrupt keys reach a consuming global listener exactly once", () => {
	const tui = new TUI({} as NodeJS.WriteStream);
	const received: string[] = [];
	let focusedCalls = 0;
	const focused: Component & {
		focused: boolean;
		handleInput(data: string): void;
	} = {
		focused: false,
		render: () => [],
		handleInput: () => {
			focusedCalls++;
		},
	};
	tui.setFocus(focused);
	tui.addInputListener(data => {
		received.push(data);
		return { consume: true };
	});

	const handleInput = (
		tui as unknown as { handleInput(data: string): void }
	).handleInput.bind(tui);
	handleInput(normalizeKeyboardInput("\x1b[27u"));
	handleInput(normalizeKeyboardInput("\x1b[99;5u"));

	assert.deepEqual(received, ["\x1b", "\x03"]);
	assert.equal(focusedCalls, 0);
});

void test("bringToFront moves an existing overlay above later registrations", () => {
	const tui = new TUI({} as NodeJS.WriteStream);
	const dashboard: Component = { render: () => ["dashboard"] };
	const currentRenderer: Component = { render: () => ["current"] };

	tui.showOverlay(dashboard);
	tui.showOverlay(currentRenderer);
	tui.bringToFront(dashboard);

	const lines = (
		tui as unknown as {
			composeOverlays(
				lines: string[],
				termWidth: number,
				termHeight: number,
				transcriptHeight: number,
			): string[];
		}
	).composeOverlays([" ".repeat(40)], 40, 1, 1);
	assert.ok(lines[0].includes("dashboard"));
	assert.ok(!lines[0].includes("current"));
});

void test("overlays replace the occupied screen cells instead of rendering past them", () => {
	const tui = new TUI({} as NodeJS.WriteStream);
	const dashboard: Component = { render: () => ["dashboard"] };
	tui.showOverlay(dashboard, { row: 0, col: 0, width: 9 });

	const lines = (
		tui as unknown as {
			composeOverlays(
				lines: string[],
				termWidth: number,
				termHeight: number,
				transcriptHeight: number,
			): string[];
		}
	).composeOverlays(["background content".padEnd(80)], 80, 1, 1);

	assert.equal(visibleWidth(lines[0]), 80);
	assert.ok(lines[0].includes("dashboard"));
	assert.ok(!lines[0].includes("background content"));
});

void test("TUI handles a Kitty Ctrl+O sequence without corrupting the render", async () => {
	const home = mkdtempSync(path.join(tmpdir(), "logician-pty-home-"));
	const themeDir = path.join(home, ".logician", "themes");
	mkdirSync(themeDir, { recursive: true });
	writeFileSync(path.join(themeDir, "dark.json"), DARK_THEME_JSON);
	const result = await runInPty({
		command: bun,
		args: ["run", entry],
		cwd: repoRoot,
		env: {
			HOME: home,
			TERM: "xterm-256color",
			LOGICIAN_TRUST: "always",
			LOGICIAN_MCP: "0",
			LOGICIAN_HOOKS: "0",
			LOGICIAN_MODEL: "test-model",
		},
		actions: [
			{ afterMs: 100, send: "s\n" },
			{ afterMs: 500, send: "\x1b[111;5u" },
		],
		timeoutMs: 4_000,
		columns: 120,
		rows: 32,
	});
	const screen = screenFromPtyResult(result, 120, 32).text();
	assert.match(screen, /› Ask Logician/);
	assert.doesNotMatch(result.output, /TUI render error/);
});

void test("plain mouse drag highlights and copies text with capture enabled in a real terminal", async () => {
	const core = path.join(
		repoRoot,
		"packages/logician/src/tui/terminal/core.ts",
	);
	const script = `import {TUI} from ${JSON.stringify(core)};
const tui = new TUI(process.stdout);
tui.setLayoutRoot({render:()=>["SELECT THIS TEXT"]});
tui.addInputListener(data => { if(data === "\\x03") { tui.stop(); process.exit(0); } return {consume:true}; });
tui.enableMouse(); tui.start();`;
	const result = await runInPty({
		command: bun,
		args: ["-e", script],
		cwd: repoRoot,
		env: { TERM: "xterm-256color", TMUX: "" },
		actions: [
			{ afterMs: 300, send: "\x1b[<0;1;1M" },
			{ afterMs: 50, send: "\x1b[<32;6;1M" },
			{ afterMs: 50, send: "\x1b[<0;6;1m" },
			{ afterMs: 50, send: "\x03" },
			{ afterMs: 50, send: "\x03" },
		],
		timeoutMs: 3000,
		columns: 40,
		rows: 8,
	});
	assert.equal(result.exitCode, 0);
	assert.ok(result.output.includes("\x1b[?1002h"));
	assert.ok(result.output.includes("\x1b[7mS\x1b[27m"));
	assert.ok(
		result.output.includes(
			`\x1b]52;c;${Buffer.from("SELECT").toString("base64")}\x07`,
		),
	);
	assert.ok(result.output.includes("\x1b[?1002l"));
});
