import { readFileSync } from "node:fs";
import { dirname } from "node:path";

/** Static workspace imports only: type-only and dynamic imports are excluded. */
export function staticWorkspaceImports(
	entry: string,
	packagesRoot: string,
): string[] {
	const transpiler = new Bun.Transpiler({ loader: "ts" });
	const pending = [entry];
	const visited = new Set<string>();
	while (pending.length) {
		const file = pending.pop();
		if (!file || visited.has(file)) continue;
		visited.add(file);
		for (const imported of transpiler.scan(readFileSync(file, "utf8"))
			.imports) {
			if (imported.kind === "dynamic-import") continue;
			if (
				!imported.path.startsWith(".") &&
				!imported.path.startsWith("@logician/")
			)
				continue;
			const target = Bun.resolveSync(imported.path, dirname(file));
			if (target.startsWith(`${packagesRoot}/`) && target.endsWith(".ts"))
				pending.push(target);
		}
	}
	return [...visited].sort();
}
