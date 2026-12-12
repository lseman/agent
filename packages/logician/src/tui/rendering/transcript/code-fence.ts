export interface CodeFence {
	marker: string;
	length: number;
	indent: number;
	language: string | null;
}

/** CommonMark-style fences: backticks or tildes, with up to three leading spaces. */
export function openCodeFence(line: string): CodeFence | undefined {
	const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
	if (!match) return undefined;
	const run = match[2] ?? "";
	const info = (match[3] ?? "").trim();
	if (run.startsWith("`") && info.includes("`")) return undefined;
	const label = info.split(/\s+/)[0]?.replace(/^\{\.?|\}$/g, "") ?? "";
	return {
		marker: run[0] ?? "`",
		length: run.length,
		indent: (match[1] ?? "").length,
		language: /^[a-z0-9_+.#-]+$/i.test(label) ? label.toLowerCase() : null,
	};
}

export function closesCodeFence(line: string, fence: CodeFence): boolean {
	const match = /^ {0,3}(`+|~+)\s*$/.exec(line);
	const run = match?.[1];
	return (
		run !== undefined && run[0] === fence.marker && run.length >= fence.length
	);
}

export function codeFenceContent(line: string, fence: CodeFence): string {
	let indent = 0;
	while (indent < fence.indent && line[indent] === " ") indent++;
	return line.slice(indent);
}
