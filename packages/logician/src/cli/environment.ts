import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Load ~/.logician/.env so MCP servers can resolve env-var placeholders.
export function loadHomeEnv(): void {
	const home = process.env.HOME || "/";
	const envPath = join(home, ".logician", ".env");
	if (!existsSync(envPath)) return;
	const lines = readFileSync(envPath, "utf8").split("\n");
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const eq = trimmed.indexOf("=");
		if (eq < 1) continue;
		const key = trimmed.slice(0, eq);
		let value = trimmed.slice(eq + 1);
		// Strip surrounding quotes (single or double)
		if (
			value.length >= 2 &&
			((value[0] === '"' && value.at(-1) === '"') ||
				(value[0] === "'" && value.at(-1) === "'"))
		) {
			value = value.slice(1, -1);
		}
		process.env[key] = value;
	}
}
