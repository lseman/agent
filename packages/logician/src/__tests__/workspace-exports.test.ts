import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dir, "../../../..");

test("the product and native build are the only workspace packages", async () => {
	const workspace = await Bun.file(path.join(root, "package.json")).json();
	expect(workspace.workspaces).toEqual([
		"packages/logician",
		"packages/log-natives",
	]);
	const product = await Bun.file(
		path.join(root, "packages/logician/package.json"),
	).json();
	expect(
		Object.keys(product.dependencies).filter(name =>
			name.startsWith("@logician/"),
		),
	).toEqual(["@logician/log-natives"]);
	expect(Object.keys(product.optionalDependencies).sort()).toEqual([
		"@huggingface/transformers",
		"usearch",
	]);
});

// Cover tests, benchmarks and type/literal dynamic imports as well as production.
test("workspace consumers use explicit package exports", async () => {
	const manifests = new Map<string, Record<string, unknown>>();
	for (const directory of ["logician", "log-natives"]) {
		const manifest = await Bun.file(
			path.join(root, `packages/${directory}/package.json`),
		).json();
		const exports = manifest.exports ?? { ".": manifest.main };
		expect(Object.keys(exports).filter(key => key.includes("*"))).toEqual([]);
		manifests.set(manifest.name, exports);
	}
	const violations: string[] = [];
	for (const pattern of [
		"packages/logician/{src,tools}/**/*.ts",
		"packages/logician/tests/**/*.mjs",
		"scripts/**/*.ts",
		"skills/**/*.ts",
	]) {
		for await (const file of new Bun.Glob(pattern).scan({ cwd: root })) {
			const source = await readFile(path.join(root, file), "utf8");
			for (const match of source.matchAll(
				/(?:from\s*|import\s*\(\s*|import\s*)["'](@logician\/[^"']+)['"]/g,
			)) {
				const specifier = match[1];
				if (!specifier) continue;
				const name = specifier.split("/").slice(0, 2).join("/");
				const subpath = specifier.slice(name.length);
				if (
					!Object.hasOwn(
						manifests.get(name) ?? {},
						subpath ? `.${subpath}` : ".",
					)
				)
					violations.push(`${file}: ${specifier}`);
			}
		}
	}
	expect(violations.sort()).toEqual([]);
});
