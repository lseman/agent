import { existsSync, promises as fs } from "node:fs";

import os from "node:os";

import path from "node:path";

import { stripJsonComments } from "../../../utilities/json-utils.ts";

// ── Shared utilities ─────────────────────────────────────────────────────────

export function resolvePluginsDir(
	env: NodeJS.ProcessEnv = process.env,
): string {
	const home = env.HOME || os.homedir();
	const override = (env.CLAUDE_CODE_PLUGIN_CACHE_DIR || "").trim();
	if (override) return path.resolve(home, override.replace(/^~(?=$|\/)/, ""));
	const openclaude = path.join(home, ".claude", "openclaude", "plugins");
	if (existsSync(openclaude)) return openclaude;
	return path.join(home, ".claude", "plugins");
}

export function normalizeInstall(
	install: Record<string, unknown>,
): Record<string, unknown> {
	return {
		scope: (install.scope as string) || "user",
		installPath: (install.installPath as string) || "",
		version: (install.version as string) || "unknown",
		installedAt: (install.installedAt as string) || "",
		lastUpdated: (install.lastUpdated as string) || "",
		gitCommitSha: (install.gitCommitSha as string) || "",
		enabled: (install.enabled as boolean) !== false,
		projectPath: (install.projectPath as string) || "",
		dependencies: Array.isArray(install.dependencies)
			? install.dependencies
			: [],
	};
}

export async function readJson(file: string): Promise<Record<string, unknown>> {
	try {
		const content = await fs.readFile(file, "utf8");
		const stripped = stripJsonComments(content);
		return JSON.parse(stripped);
	} catch (_e: unknown) {
		return {};
	}
}

export async function isDir(p: string): Promise<boolean> {
	if (!p) return false;
	try {
		return (await fs.stat(p)).isDirectory();
	} catch (_e: unknown) {
		return false;
	}
}

export async function childDirNames(dir: string): Promise<string[]> {
	try {
		return (await fs.readdir(dir, { withFileTypes: true }))
			.filter(d => d.isDirectory())
			.map(d => d.name)
			.sort();
	} catch (_e: unknown) {
		return [];
	}
}

export async function markdownNames(dir: string): Promise<string[]> {
	const out: string[] = [];
	async function walk(base: string): Promise<void> {
		try {
			for (const entry of await fs.readdir(base, { withFileTypes: true })) {
				const full = path.join(base, entry.name);
				if (entry.isDirectory()) await walk(full);
				else if (entry.name.endsWith(".md")) out.push(path.relative(dir, full));
			}
		} catch {
			/* no-op */
		}
	}
	await walk(dir);
	return out.sort();
}

export async function findPluginManifest(root: string): Promise<string | null> {
	const direct = path.join(root, ".claude-plugin", "plugin.json");
	if (await fileExists(direct)) return direct;
	try {
		for (const entry of await fs.readdir(root, { withFileTypes: true })) {
			if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
			const nested = path.join(
				root,
				entry.name,
				".claude-plugin",
				"plugin.json",
			);
			if (await fileExists(nested)) return nested;
		}
	} catch {
		/* no-op */
	}
	return null;
}

export async function fileExists(file: string): Promise<boolean> {
	try {
		await fs.access(file);
		return true;
	} catch (_e: unknown) {
		return false;
	}
}

export async function gitHead(cwd: string): Promise<string> {
	const { execFile } = await import("node:child_process");
	const { promisify } = await import("node:util");
	const execFileAsync = promisify(execFile);
	try {
		const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
			cwd,
			timeout: 10_000,
		});
		const sha = String(stdout).trim();
		return /^[a-f0-9]{40}$/i.test(sha) ? sha : "";
	} catch (_e: unknown) {
		return "";
	}
}

export async function copyDir(src: string, dst: string): Promise<void> {
	await fs.mkdir(dst, { recursive: true });
	for (const entry of await fs.readdir(src, { withFileTypes: true })) {
		const from = path.join(src, entry.name);
		const to = path.join(dst, entry.name);
		if (entry.isDirectory()) await copyDir(from, to);
		else if (entry.isSymbolicLink()) {
			const target = await fs.readlink(from);
			if (!path.isAbsolute(target))
				await fs.symlink(target, to).catch(() => undefined);
		} else if (entry.isFile()) await fs.copyFile(from, to);
	}
}

export function sanitize(value: string): string {
	return (
		value.replace(/[^a-zA-Z0-9\-_]/g, "-").replace(/^-+|-+$/g, "") || "unknown"
	);
}

export function nowIso(): string {
	return new Date().toISOString();
}
