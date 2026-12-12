import { expect, test } from "bun:test";
import { wrapCodeLine } from "../rendering/transcript/code-layout.ts";
import { detectLanguage } from "../rendering/transcript/file-language.ts";
import { highlight } from "../rendering/transcript/highlight.ts";
import { renderFileContent } from "../rendering/transcript/render/content.ts";
import { renderMarkdownLines } from "../rendering/transcript/render/markdown-table.ts";
import { visibleWidth } from "../terminal/primitives.ts";
import { initTheme, theme } from "../terminal/theme.ts";

const plain = (text: string) =>
	text.replace(new RegExp("\\u001b\\[[\\d;]*m", "g"), "");
initTheme("dark");

test("code wrapping preserves indentation, repeated spaces, tabs, and graphemes", () => {
	const code = "  const  label = '👩‍💻界';  ";
	const rows = wrapCodeLine(highlight(code, "typescript").value, 12);
	expect(rows.map(plain).join("")).toBe(code);
	expect(rows.every(row => visibleWidth(row) <= 12)).toBe(true);
	expect(rows.some(row => row.includes("👩‍💻"))).toBe(true);
	expect(wrapCodeLine("\tfoo\tbar", 6).map(plain).join("")).toBe("    foo bar");
});

test("wrapped file previews render every source segment once with continuation gutters", () => {
	const code = "const sentence = 'a long unbroken string with  two spaces';";
	const rows = renderFileContent(code, 24, 1, "typescript", true).map(plain);
	expect(rows.length).toBeGreaterThan(1);
	expect(rows[0]?.startsWith("1 │ ")).toBe(true);
	expect(rows.slice(1).every(row => row.startsWith("  │ "))).toBe(true);
	expect(rows.map(row => row.slice(4)).join("")).toBe(code);
	expect(rows.every(row => visibleWidth(row) <= 24)).toBe(true);
});

test("multiline syntax tokens carry their color across physical source rows", () => {
	const result = highlight(
		"/* comment\n   continuation */\nconst value = 1;",
		"typescript",
	).value.split("\n");
	expect(result[1]?.startsWith(theme.fgRaw("syntaxComment"))).toBe(true);
	expect(result[2]?.startsWith(theme.fgRaw("mdCodeBlock"))).toBe(true);
});

test("unknown language labels remain readable in file previews", () => {
	const code = "one  two\n  three";
	expect(
		renderFileContent(code, 40, 2, "made-up-language", true).map(plain),
	).toEqual(["1 │ one  two", "2 │   three"]);
});

test("code fences preserve blank rows, support tilde fences and respect opener length", () => {
	const code = "~~~~typescript\n\nconst value = 1;\n```\n~~~~";
	const rows = renderMarkdownLines(code, 28, false).map(plain);
	expect(rows[0]).toContain("typescript · 3 lines");
	expect(rows[1]).toBe("  │ ");
	expect(rows[3]).toBe("  │ ```");
	expect(rows.at(-1)).toBe("  └─");
	const longer = renderMarkdownLines("````text\n```\n````", 30, false)
		.map(plain)
		.join("\n");
	expect(longer).toContain("│ ```");
});

test("streaming code surfaces wrap within the available width and settle their state", () => {
	const source =
		"```typescript\nconst sentence = 'long line with spaces and 界';";
	const streaming = renderMarkdownLines(source, 34, true).map(plain);
	expect(streaming[0]).toContain("streaming");
	expect(streaming.every(row => visibleWidth(row) <= 34)).toBe(true);
	const settled = renderMarkdownLines(`${source}\n\`\`\``, 34, false).map(
		plain,
	);
	expect(settled.join("\n")).not.toContain("streaming");
	expect(settled.at(-1)).toBe("  └─");
});

test("file language detection covers extensionless and modern module filenames", () => {
	for (const [name, language] of [
		["/project/Dockerfile", "dockerfile"],
		["Makefile", "makefile"],
		["CMakeLists.txt", "cmake"],
		["config.nix", "nix"],
		["lib.mts", "typescript"],
		["C:\\src\\widget.TSX", "tsx"],
	])
		expect(detectLanguage(name)).toBe(language);
});

test("diff wrapping preserves code spacing and semantic markers with syntax colors", async () => {
	const { renderCodeDiff } = await import(
		"../rendering/transcript/render/diff.ts"
	);
	const code = "  const  sentence = 'a long highlighted replacement';";
	const rows = renderCodeDiff(`+${code}`, 24, "typescript");
	expect(
		rows
			.map(plain)
			.map(row => row.slice(1))
			.join(""),
	).toBe(code);
	expect(rows.every(row => visibleWidth(row) <= 24)).toBe(true);
	expect(rows.every(row => row.startsWith(theme.fgRaw("diffAdded")))).toBe(
		true,
	);
	expect(rows.join("")).toContain(theme.fgRaw("syntaxKeyword"));
});

test("fence metadata cannot add terminal control sequences to the language label", async () => {
	const { openCodeFence } = await import(
		"../rendering/transcript/code-fence.ts"
	);
	expect(openCodeFence("```c++ title=example")?.language).toBe("c++");
	expect(openCodeFence("```{.typescript}")?.language).toBe("typescript");
	expect(openCodeFence("```\u001b]0;title\u0007")?.language).toBeNull();
});
