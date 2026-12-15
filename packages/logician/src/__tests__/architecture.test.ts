import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

async function sourceFiles(root: string): Promise<string[]> {
	const entries = await readdir(root, { withFileTypes: true });
	return (
		await Promise.all(
			entries.map(entry => {
				const target = path.join(root, entry.name);
				return entry.isDirectory()
					? sourceFiles(target)
					: Promise.resolve(entry.name.endsWith(".ts") ? [target] : []);
			}),
		)
	).flat();
}

async function workspacePackageRoots(workspaceRoot: string): Promise<string[]> {
	const manifest = JSON.parse(
		await readFile(path.join(workspaceRoot, "package.json"), "utf8"),
	) as { workspaces: string[] };
	const roots = new Set<string>();
	for (const pattern of manifest.workspaces) {
		for await (const file of new Bun.Glob(`${pattern}/package.json`).scan({
			cwd: workspaceRoot,
		})) {
			roots.add(path.dirname(path.resolve(workspaceRoot, file)));
		}
	}
	return [...roots].sort();
}

async function workspaceDependencyGraph(
	workspaceRoot: string,
): Promise<Map<string, string[]>> {
	const graph = new Map<string, string[]>();
	for (const packageRoot of await workspacePackageRoots(workspaceRoot)) {
		const manifest = JSON.parse(
			await readFile(path.join(packageRoot, "package.json"), "utf8"),
		) as { name: string; dependencies?: Record<string, string> };
		graph.set(
			manifest.name,
			Object.keys(manifest.dependencies ?? {}).filter(name =>
				name.startsWith("@logician/"),
			),
		);
	}
	return graph;
}

function packageName(specifier: string): string {
	return specifier.split("/").slice(0, 2).join("/");
}

describe("workspace package architecture", () => {
	test("runtime declares every workspace package imported by production source", async () => {
		const packageRoot = path.resolve(import.meta.dir, "../..");
		const manifest = JSON.parse(
			await readFile(path.join(packageRoot, "package.json"), "utf8"),
		) as { dependencies?: Record<string, string> };
		const imported = new Set<string>();
		for (const file of await sourceFiles(path.join(packageRoot, "src"))) {
			if (file.includes(`${path.sep}__tests__${path.sep}`)) continue;
			const source = await readFile(file, "utf8");
			for (const match of source.matchAll(
				/from\s+["'](@logician\/[^"']+)["']/g,
			)) {
				imported.add(packageName(match[1]));
			}
		}
		const undeclared = [...imported]
			.filter(name => !(name in (manifest.dependencies ?? {})))
			.sort();
		expect(undeclared).toEqual([]);
	});

	test("workspace package dependency graph is acyclic", async () => {
		const workspaceRoot = path.resolve(import.meta.dir, "../../../..");
		const graph = await workspaceDependencyGraph(workspaceRoot);

		const cycles: string[] = [];
		const visit = (name: string, path: string[]): void => {
			const cycleStart = path.indexOf(name);
			if (cycleStart >= 0) {
				cycles.push([...path.slice(cycleStart), name].join(" -> "));
				return;
			}
			for (const dependency of graph.get(name) ?? []) {
				if (graph.has(dependency)) visit(dependency, [...path, name]);
			}
		};
		for (const name of graph.keys()) visit(name, []);
		expect([...new Set(cycles)].sort()).toEqual([]);
	});

	test("workspace dependencies resolve to declared workspaces", async () => {
		const workspaceRoot = path.resolve(import.meta.dir, "../../../..");
		const graph = await workspaceDependencyGraph(workspaceRoot);
		const missing = [...graph.entries()].flatMap(([name, dependencies]) =>
			dependencies
				.filter(dependency => !graph.has(dependency))
				.map(dependency => `${name} -> ${dependency}`),
		);
		expect(missing.sort()).toEqual([]);
	});

	test("native build does not depend on the application", async () => {
		const workspaceRoot = path.resolve(import.meta.dir, "../../../..");
		const graph = await workspaceDependencyGraph(workspaceRoot);
		expect(graph.get("@logician/log-natives")).toEqual([]);
	});
});

/**
 * Source modules: top-level folders, with each capability and adapter its own
 * module. A new top-level folder has to be added here deliberately.
 */
const TOP_LEVEL_MODULES = [
	"adapters",
	"cli",
	"engine",
	"tui",
	"retrieval",
	"application",
	"configuration",
	"context",
	"diagnostics",
	"events",
	"features",
	"persistence",
	"resources",
	"tools",
	"transcript",
	"trust",
	"utilities",
].sort();

function moduleOf(relative: string): string | undefined {
	const parts = relative.split(path.sep);
	if (parts.length === 1) return undefined; // public entry-point files
	if (
		(parts[0] === "features" || parts[0] === "adapters") &&
		parts.length > 2
	) {
		return `${parts[0]}/${parts[1]}`;
	}
	return parts[0];
}

describe("runtime source layout", () => {
	const sourceRoot = path.resolve(import.meta.dir, "..");

	test("coding runtime does not import optional research, memory, retrieval, or reasoning implementations", async () => {
		const files = new Set(await sourceFiles(sourceRoot));
		const transpiler = new Bun.Transpiler({ loader: "ts" });
		const pending = [path.join(sourceRoot, "application/agent-runtime.ts")];
		const visited = new Set<string>();
		while (pending.length) {
			const file = pending.pop();
			if (!file) break;
			if (visited.has(file)) continue;
			visited.add(file);
			for (const { path: specifier } of transpiler.scan(
				await readFile(file, "utf8"),
			).imports) {
				if (!specifier.startsWith(".")) continue;
				const target = path
					.resolve(path.dirname(file), specifier)
					.replace(/\.js$/, ".ts");
				const resolved = [
					target,
					`${target}.ts`,
					path.join(target, "index.ts"),
				].find(candidate => files.has(candidate));
				if (resolved) pending.push(resolved);
			}
		}
		expect(
			[...visited].filter(
				file =>
					file.includes("/src/retrieval/") ||
					/\/features\/(memoriam|rag|reasoning|eoh|autoresearch)\//.test(
						file,
					) ||
					/\/features\/eval\/(completion-[^/]+|wait-tool|extension)\.ts$/.test(
						file,
					),
			),
		).toEqual([]);
	});

	test("source contains only the known top-level modules", async () => {
		const directories = (await readdir(sourceRoot, { withFileTypes: true }))
			.filter(entry => entry.isDirectory() && entry.name !== "__tests__")
			.map(entry => entry.name)
			.sort();
		expect(directories).toEqual(TOP_LEVEL_MODULES);
	});

	test("module dependency graph is acyclic (runtime imports)", async () => {
		const transpiler = new Bun.Transpiler({ loader: "ts" });
		const graph = new Map<string, Set<string>>();
		for (const file of await sourceFiles(sourceRoot)) {
			if (file.includes(`${path.sep}__tests__${path.sep}`)) continue;
			const from = moduleOf(path.relative(sourceRoot, file));
			if (!from) continue;
			for (const { path: specifier } of transpiler.scan(
				await readFile(file, "utf8"),
			).imports) {
				if (!specifier.startsWith(".")) continue;
				const to = moduleOf(
					path.relative(
						sourceRoot,
						path.resolve(path.dirname(file), specifier),
					),
				);
				if (!to || to === from) continue;
				const edges = graph.get(from) ?? new Set<string>();
				edges.add(to);
				graph.set(from, edges);
			}
		}
		const cycles = new Set<string>();
		const visit = (name: string, stack: string[]): void => {
			const start = stack.indexOf(name);
			if (start >= 0) {
				cycles.add([...stack.slice(start), name].join(" -> "));
				return;
			}
			for (const next of graph.get(name) ?? []) visit(next, [...stack, name]);
		};
		for (const name of graph.keys()) visit(name, []);
		expect([...cycles].sort()).toEqual([]);
	});

	test("every public export resolves to a source file", async () => {
		const packageRoot = path.resolve(sourceRoot, "..");
		const manifest = JSON.parse(
			await readFile(path.join(packageRoot, "package.json"), "utf8"),
		) as { exports?: Record<string, string> };
		const missing: string[] = [];
		for (const [name, target] of Object.entries(manifest.exports ?? {})) {
			try {
				if (target.includes("*")) {
					const matches = await Array.fromAsync(
						new Bun.Glob(target).scan({ cwd: packageRoot }),
					);
					if (matches.length === 0) missing.push(`${name} -> ${target}`);
				} else {
					await readFile(path.resolve(packageRoot, target));
				}
			} catch {
				missing.push(`${name} -> ${target}`);
			}
		}
		expect(missing).toEqual([]);
	});
});

test("terminal and headless clients use the shared application harness", async () => {
	const sourceRoot = path.resolve(import.meta.dir, "..");
	const violations: string[] = [];
	for (const directory of ["cli", "tui"]) {
		for (const file of await sourceFiles(path.join(sourceRoot, directory))) {
			if (file.includes(`${path.sep}__tests__${path.sep}`)) continue;
			const source = await readFile(file, "utf8");
			if (/\b(?:AgentRuntime|AgentSession|runAgentLoop)\b/.test(source)) {
				violations.push(path.relative(sourceRoot, file));
			}
		}
	}
	expect(violations).toEqual([]);
});

test("conversation ownership is independent of provider and compatibility implementations", async () => {
	const sourceRoot = path.resolve(import.meta.dir, "..");
	const transpiler = new Bun.Transpiler({ loader: "ts" });
	const violations: string[] = [];
	for (const file of await sourceFiles(
		path.join(sourceRoot, "application/conversation"),
	)) {
		for (const item of transpiler.scan(await readFile(file, "utf8")).imports) {
			if (/adapters\/|features\/extensions\//.test(item.path))
				violations.push(item.path);
		}
	}
	expect(violations).toEqual([]);
});
