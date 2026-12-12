// Render the actual code surfaces into a dark/light HTML review fixture.
// Run: bun packages/logician/src/tui/__tests__/preview-code-surfaces.ts [output.html]
import { readFileSync } from "node:fs";
import { renderFileContent } from "../rendering/transcript/render/content.ts";
import { renderCodeDiff } from "../rendering/transcript/render/diff.ts";
import { renderMarkdownLines } from "../rendering/transcript/render/markdown-table.ts";
import { initTheme } from "../terminal/theme.ts";

process.env.COLORTERM = "truecolor";
const code = `/* Keep the queue responsive.\n   Workers share one cancellation scope. */\nexport class Worker {\n  async run(task: string): Promise<boolean> {\n    const label = "A long string keeps its spaces and syntax when the terminal becomes narrow";\n    return true;\n  }\n}`;
const escapeHtml = (value: string) =>
	value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
function html(line: string) {
	let result = "",
		cursor = 0,
		color = "inherit";
	const regex = new RegExp("\\u001b\\[([\\d;]*)m", "g");
	for (const match of line.matchAll(regex)) {
		result += `<span style="color:${color}">${escapeHtml(line.slice(cursor, match.index))}</span>`;
		const numbers = match[1].split(";").map(Number);
		if (numbers[0] === 38 && numbers[1] === 2)
			color = `rgb(${numbers.slice(2).join(",")})`;
		else if (numbers[0] === 0 || numbers[0] === 39) color = "inherit";
		cursor = match.index + match[0].length;
	}
	return `${result}<span style="color:${color}">${escapeHtml(line.slice(cursor))}</span>`;
}
function panel(name: string) {
	initTheme(name);
	const json = readTheme(name);
	const sections: Array<[string, string[]]> = [
		[
			"RESPONSE · typed code",
			renderMarkdownLines(`\`\`\`typescript\n${code}\n\`\`\``, 58, false),
		],
		[
			"READ · src/worker.ts",
			renderFileContent(code, 58, code.split("\n").length, "typescript", true),
		],
		[
			"EDIT · src/worker.ts",
			renderCodeDiff(
				"@@ -3,1 +3,1 @@\n-  const label = 'old';\n+  const  label = 'New highlighted content preserves  repeated spaces through soft wraps';",
				58,
				"typescript",
			),
		],
		[
			"STREAMING · worker example",
			renderMarkdownLines(
				"```typescript\nconst pending = await queue.next();",
				58,
				true,
			),
		],
	];
	return `<section style="background:${json.vars.canvas};color:${json.vars.fg}"><header>LOGICIAN <small>${name}</small></header>${sections.map(([label, rows]) => `<h2>${label}</h2><pre>${rows.map(html).join("\n")}</pre>`).join("")}</section>`;
}
function readTheme(name: string) {
	return JSON.parse(
		readFileSync(new URL(`../../themes/${name}.json`, import.meta.url), "utf8"),
	);
}
const page = `<!doctype html><meta charset="utf-8"><style>*{box-sizing:border-box}body{margin:0;padding:24px;background:#11151d;display:flex;gap:20px;font-family:ui-monospace,'DejaVu Sans Mono',monospace}section{padding:24px;border-radius:12px;width:554px}header{font-size:19px;font-weight:bold;letter-spacing:1px}small{font-size:12px;font-weight:normal;opacity:.75;float:right}h2{font-size:11px;letter-spacing:1.2px;margin-top:25px;opacity:.7}pre{font:13px/1.55 ui-monospace,'DejaVu Sans Mono',monospace;margin:10px 0 0}</style>${panel("dark")}${panel("light")}`;
const output = process.argv[2] ?? "/tmp/logician-code-surfaces.html";
await Bun.write(output, page);
console.log(output);
