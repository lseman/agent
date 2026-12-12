import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

test("default TUI does not load the autoresearch engine", () => {
	const packagesRoot = resolve(import.meta.dir, "../../../..");
	const pending = [resolve(import.meta.dir, "../application/tui.ts")];
	const visited = new Set<string>();
	const researchImports: string[] = [];
	const transpiler = new Bun.Transpiler({ loader: "ts" });
	while (pending.length) {
		const file = pending.pop();
		if (!file || visited.has(file)) continue;
		visited.add(file);
		for (const { path: specifier } of transpiler.scan(
			readFileSync(file, "utf8"),
		).imports) {
			if (specifier.startsWith("../../features/autoresearch/session.ts"))
				researchImports.push(file);
			if (!specifier.startsWith(".") && !specifier.startsWith("@logician/"))
				continue;
			const target = Bun.resolveSync(specifier, dirname(file));
			if (
				target.includes("/features/autoresearch/") &&
				!target.endsWith("/extension.ts")
			)
				researchImports.push(file);
			if (target.startsWith(packagesRoot) && target.endsWith(".ts"))
				pending.push(target);
		}
	}
	expect(researchImports).toEqual([]);
});
