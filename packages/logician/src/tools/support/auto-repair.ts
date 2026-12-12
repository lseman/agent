// Parse-only post-edit diagnostics. Never import or execute the edited module.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const LOADERS = new Map<string, "js" | "jsx" | "ts" | "tsx">([
	[".js", "js"],
	[".mjs", "js"],
	[".cjs", "js"],
	[".jsx", "jsx"],
	[".ts", "ts"],
	[".mts", "ts"],
	[".cts", "ts"],
	[".tsx", "tsx"],
]);
// Node hosts use the installed Bun parser, with a fixed program and separate args.
// No package download, project configuration, module resolution, or target execution.
const PARSE_PROGRAM = `
const [file, loader] = process.argv.slice(1);
let source;
try { source = await Bun.file(file).text(); } catch { console.log("null"); process.exit(0); }
try { new Bun.Transpiler({ loader }).scan(source); console.log("null"); }
catch (error) { console.log(JSON.stringify(error.message || String(error))); }
`;

/** Return a syntax diagnostic, or null for valid/unsupported/unavailable input. */
export async function checkFileParse(filePath: string): Promise<string | null> {
	const loader = LOADERS.get(path.extname(filePath).toLowerCase());
	if (!loader) return null;
	if (typeof Bun !== "undefined") {
		let source: string;
		try {
			source = await readFile(filePath, "utf8");
		} catch {
			return null;
		}
		try {
			new Bun.Transpiler({ loader }).scan(source);
			return null;
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	}
	try {
		const { stdout } = await execFileAsync(
			"bun",
			["--eval", PARSE_PROGRAM, path.resolve(filePath), loader],
			{ timeout: 5000 },
		);
		const diagnostic: unknown = JSON.parse(stdout);
		return typeof diagnostic === "string" ? diagnostic : null;
	} catch {
		// Diagnostics are best-effort when the parser executable is unavailable.
		return null;
	}
}
