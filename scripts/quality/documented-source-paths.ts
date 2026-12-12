import { resolve } from "node:path";

const root = resolve(process.argv[2] ?? resolve(import.meta.dir, "../.."));
const suffixes = new Set<string>();
let sources = 0;
for await (const source of new Bun.Glob("packages/*/{src,tools,scripts}/**/*.{ts,tsx}").scan(
	root,
)) {
	const parts = source.split("/");
	for (let index = 0; index < parts.length; index++)
		suffixes.add(parts.slice(index).join("/"));
	sources++;
}

let documents = 0;
let references = 0;
const missing: string[] = [];
for await (const document of new Bun.Glob(
	"docs/{architecture,guides,reference}/**/*.md",
).scan(root)) {
	documents++;
	const markdown = await Bun.file(resolve(root, document)).text();
	for (const match of markdown.matchAll(/`([^`\n]+)`/g)) {
		const candidate = match[1] ?? "";
		// Check literal source paths, not commands, import specifiers, or examples
		// containing placeholders. Short references must match a source-path suffix.
		if (!/^[\w./-]+\.tsx?$/.test(candidate)) continue;
		const source = candidate.replace(/^\.\//, "");
		references++;
		if (!suffixes.has(source)) {
			const line = markdown.slice(0, match.index).split("\n").length;
			missing.push(`${document}:${line}: ${candidate}`);
		}
	}
}

if (!documents || !sources || !references) {
	console.error(
		"Source-path audit requires documentation, sources, and literal path references.",
	);
	process.exitCode = 1;
} else if (missing.length) {
	console.error(
		`Missing documented source paths:\n${missing.sort().join("\n")}`,
	);
	process.exitCode = 1;
} else {
	console.log(
		`Verified ${references} source-path references in ${documents} current documentation files against ${sources} source files.`,
	);
}
