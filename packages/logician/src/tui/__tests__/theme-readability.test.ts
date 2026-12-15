import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InputBar } from "../input/input-bar.ts";
import { Separator } from "../rendering/separator.ts";
import { renderFileContent } from "../rendering/transcript/render/content.ts";
import { renderMarkdownLines } from "../rendering/transcript/render/markdown-table.ts";
import { CURSOR_MARKER } from "../terminal/core.ts";
import {
	initTheme,
	type ThemeColor,
	theme,
	themeSwatches,
} from "../terminal/theme.ts";

const home = process.env.HOME;
const colorterm = process.env.COLORTERM;
let tempHome: string;
beforeEach(() => {
	tempHome = mkdtempSync(join(tmpdir(), "logician-themes-"));
	process.env.HOME = tempHome;
});
afterEach(() => {
	if (home === undefined) delete process.env.HOME;
	else process.env.HOME = home;
	if (colorterm === undefined) delete process.env.COLORTERM;
	else process.env.COLORTERM = colorterm;
	rmSync(tempHome, { recursive: true, force: true });
	initTheme("dark");
});

function rgb(ansi: string): number[] {
	const values = ansi.slice(2, -1).split(";").map(Number);
	if (values[1] === 2) return values.slice(2);
	const index = values[2];
	if (index >= 232) return Array(3).fill(8 + (index - 232) * 10);
	if (index < 16)
		throw new Error(
			"Bundled colors must not depend on terminal ANSI overrides",
		);
	const n = index - 16,
		cube = [0, 95, 135, 175, 215, 255];
	return [cube[Math.floor(n / 36)], cube[Math.floor(n / 6) % 6], cube[n % 6]];
}
function luminance(color: number[]): number {
	return color
		.map(v => {
			const c = v / 255;
			return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
		})
		.reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
}
function contrast(a: number[], b: number[]): number {
	const x = luminance(a),
		y = luminance(b);
	return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
function hexToRgb(hex: string): number[] {
	const c = hex.replace("#", "");
	return [
		parseInt(c.slice(0, 2), 16),
		parseInt(c.slice(2, 4), 16),
		parseInt(c.slice(4, 6), 16),
	];
}
function resolveVar(
	value: string,
	vars: Record<string, string>,
	visited = new Set<string>(),
): string {
	if (value.startsWith("#")) return value;
	if (visited.has(value)) throw new Error(`Circular variable: ${value}`);
	visited.add(value);
	return resolveVar(vars[value], vars, visited);
}

for (const mode of ["truecolor", "256color"]) {
	test(`all bundled themes keep text and borders legible in ${mode}`, () => {
		process.env.COLORTERM = mode === "truecolor" ? "truecolor" : "";
		const dir = join(import.meta.dir, "../../../themes");
		for (const file of readdirSync(dir).filter(f => f.endsWith(".json"))) {
			const json = JSON.parse(readFileSync(join(dir, file), "utf8"));
			initTheme(json.name);
			expect(theme.name).toBe(json.name);
			expect(new Set(rgb(theme.fgRaw("inputBarBorder"))).size).toBe(1);
			for (const surface of ["mdCodeBlockBg", "toolBlockBg"] as const) {
				const background = rgb(theme.bgRaw(surface));
				for (const token of [
					"text",
					"toolTitle",
					"toolOutput",
					"terminalOutput",
					"mdCodeBlock",
					"thinkingText",
					"muted",
					"dim",
					"syntaxKeyword",
					"syntaxString",
					"syntaxComment",
					"syntaxNumber",
					"syntaxFunction",
					"syntaxType",
					"syntaxConstant",
					"syntaxOperator",
					"syntaxPunctuation",
					"syntaxAttribute",
					"jsonKey",
					"jsonString",
					"jsonNumber",
					"jsonKeyword",
					"jsonPunctuation",
					"toolSuccess",
					"toolError",
					"toolRunning",
				] as ThemeColor[]) {
					expect(
						contrast(rgb(theme.fgRaw(token)), background),
						`${json.name}: ${token} on ${surface}`,
					).toBeGreaterThanOrEqual(4.5);
				}
				for (const token of [
					"border",
					"borderMuted",
					"mdCodeBlockBorder",
				] as ThemeColor[]) {
					expect(
						contrast(rgb(theme.fgRaw(token)), background),
						`${json.name}: ${token} on ${surface}`,
					).toBeGreaterThanOrEqual(2.5);
				}
			}
			// The TUI leaves the terminal's own background unchanged, so text
			// rendered outside code/tool blocks sits on `canvas` — the theme's
			// documented stand-in for that background (see themes/README.md).
			const rawCanvas = json.vars?.canvas;
			if (typeof rawCanvas === "string") {
				const canvas = hexToRgb(resolveVar(rawCanvas, json.vars ?? {}));
				for (const token of [
					"text",
					"userText",
					"assistantText",
					"systemText",
					"mdHeading",
					"mdLink",
					"inlineCode",
					"muted",
					"dim",
					"header",
					"prompt",
					"inputText",
					"inputPlaceholder",
					"userLabel",
				] as ThemeColor[]) {
					expect(
						contrast(rgb(theme.fgRaw(token)), canvas),
						`${json.name}: ${token} on canvas`,
					).toBeGreaterThanOrEqual(4.5);
				}
				for (const token of [
					"border",
					"borderMuted",
					"inputBarBorder",
				] as ThemeColor[]) {
					expect(
						contrast(rgb(theme.fgRaw(token)), canvas),
						`${json.name}: ${token} on canvas`,
					).toBeGreaterThanOrEqual(2.5);
				}
			}
		}
	});
}

test("existing composer and dividers recolor at the same width after a theme switch", () => {
	process.env.COLORTERM = "truecolor";
	initTheme("dark");
	const input = new InputBar();
	const border = new Separator("inputBarBorder");
	const divider = new Separator();
	const before = [input.render(80), border.render(80), divider.render(80)];
	initTheme("light");
	const after = [
		input.render(80),
		border.render(80),
		divider.render(80),
	] as const;
	for (let i = 0; i < before.length; i++)
		expect(after[i]).not.toEqual(before[i]);
	expect(after[0][0]).toContain(`${theme.fgRaw("prompt")}\x1b[1m`);
	expect(after[0][0]).toContain(
		`${theme.fgRaw("inputPlaceholder")}${CURSOR_MARKER}Ask`,
	);
	expect(after[1][0]).toStartWith(theme.fgRaw("inputBarBorder"));
	expect(input.render(80)).toBe(after[0]);
});

for (const mode of ["bashMode", "pythonMode"] as const) {
	test(`${mode} follows theme switches in single and multiline input`, () => {
		process.env.COLORTERM = "truecolor";
		const input = new InputBar();
		input.modeColor = mode;
		for (const value of ["command", "first\nsecond"]) {
			initTheme("dark");
			input.valueText = value;
			const before = input.render(80);
			initTheme("light");
			const after = input.render(80);
			expect(after).not.toEqual(before);
			for (const line of after) expect(line).toContain(theme.fgRaw(mode));
		}
	});
}

test("code surfaces survive nested resets and syntax follows theme switches", () => {
	process.env.COLORTERM = "truecolor";
	initTheme("dark");
	const code = '```typescript\nconst greeting = "hello";\n```';
	const dark = renderMarkdownLines(code, 80, false).join("\n");
	initTheme("light");
	const light = renderMarkdownLines(code, 80, false).join("\n");
	expect(light).not.toBe(dark);
	expect(light).toContain(theme.fgRaw("jsonKeyword"));
	expect(light).toContain(theme.fgRaw("jsonString"));
	expect(light).not.toContain("\x1b[48");
	const bg = theme.bgRaw("mdCodeBlockBg");
	const nested = theme.bg(
		"mdCodeBlockBg",
		`${theme.fg("text", "first")} second`,
	);
	expect(nested).toContain(`\x1b[0m${bg} second`);
	// Code/file surfaces render with no fill — foreground colors only, so
	// highlighted syntax sits directly on the terminal's own background.
	const file = renderFileContent("hello", 80, 1, undefined, true)[0];
	expect(file.startsWith(theme.fgRaw("dim"))).toBe(true);
	expect(file).not.toContain("\x1b[48");
});

test("composer borders use one theme color across the full terminal width", () => {
	const border = new Separator("inputBarBorder");
	for (const name of ["dark", "light"]) {
		initTheme(name);
		for (const width of [1, 3, 4, 42, 92, 128]) {
			expect(border.render(width)).toEqual([
				theme.fg("inputBarBorder", "─".repeat(width)),
			]);
		}
	}
});

for (const mode of ["truecolor", "256color"]) {
	test(`speaker accents and menu colors remain distinct and readable in ${mode}`, () => {
		process.env.COLORTERM = mode === "truecolor" ? "truecolor" : "";
		for (const name of ["dark", "light"]) {
			initTheme(name);
			const palette = JSON.parse(
				readFileSync(
					join(import.meta.dir, "../../../themes", `${name}.json`),
					"utf8",
				),
			);
			const colors = [
				"prompt",
				"responseLabel",
				"reasoningLabel",
				"success",
				"warning",
				"error",
			] as const;
			expect(new Set(colors.map(role => theme.fgRaw(role))).size).toBe(
				colors.length,
			);
			for (const bg of [
				hexToRgb(palette.vars.canvas),
				rgb(theme.bgRaw("toolBlockBg")),
			]) {
				for (const role of [
					...colors,
					"selected",
					"active",
					"phaseStreaming",
					"contextGood",
					"contextWarning",
					"contextCritical",
					"toolTitle",
					"accent",
				] as const) {
					expect(
						contrast(rgb(theme.fgRaw(role)), bg),
						`${name} ${role}`,
					).toBeGreaterThanOrEqual(4.5);
				}
			}
		}
	});
}
test("theme swatches preview another palette without changing the current one", () => {
	initTheme("dark");
	const preview = themeSwatches("light");
	expect(Bun.stripANSI(preview)).toBe("● ● ● ● ● ●");
	expect(preview).not.toBe(themeSwatches("dark"));
	expect(themeSwatches("missing-theme")).toBe("Preview unavailable");
	expect(theme.name).toBe("dark");
});
