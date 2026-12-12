import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";

export interface SourceFingerprint {
	sha256: string;
	files: Array<{ path: string; bytes: number; sha256: string }>;
}

/** Fingerprint package source trees and manifests, including untracked sources. */
export async function fingerprintSources(
	root: string,
): Promise<SourceFingerprint> {
	const inputs: string[] = ["package.json", "bun.lock"];
	async function walk(relative: string): Promise<void> {
		if ((await lstat(path.join(root, relative))).isSymbolicLink()) return;
		for (const entry of await readdir(path.join(root, relative), {
			withFileTypes: true,
		})) {
			if (entry.isSymbolicLink()) continue;
			const name = path.posix.join(relative, entry.name);
			if (entry.isDirectory()) await walk(name);
			else if (
				entry.isFile() &&
				/\.(?:[cm]?[jt]sx?|json|md|toml|py|rs|c|cc|cpp|h|hpp|sh|txt|ya?ml|html|css|svg)$/.test(
					entry.name,
				)
			)
				inputs.push(name);
		}
	}
	for (const entry of await readdir(path.join(root, "packages"), {
		withFileTypes: true,
	})) {
		if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
		const relative = path.posix.join("packages", entry.name);
		inputs.push(path.posix.join(relative, "package.json"));
		for (const directory of ["src", "tools"]) {
			try {
				await walk(path.posix.join(relative, directory));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
	}
	const files: SourceFingerprint["files"] = [];
	for (const relative of inputs.sort()) {
		let bytes: Buffer;
		try {
			if ((await lstat(path.join(root, relative))).isSymbolicLink()) continue;
			bytes = await readFile(path.join(root, relative));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		files.push({
			path: relative,
			bytes: bytes.length,
			sha256: createHash("sha256").update(bytes).digest("hex"),
		});
	}
	if (!files.some(file => file.path.includes("/src/")))
		throw new Error("Source fingerprint has no package sources");
	const digest = createHash("sha256");
	for (const file of files)
		digest.update(`${file.path}\0${file.bytes}\0${file.sha256}\n`);
	return { sha256: digest.digest("hex"), files };
}

async function git(root: string, args: string[]): Promise<string | null> {
	try {
		const child = Bun.spawn(
			["git", "--no-optional-locks", "-c", "core.fsmonitor=false", ...args],
			{
				cwd: root,
				stdout: "pipe",
				stderr: "ignore",
				stdin: "ignore",
			},
		);
		const deadline = setTimeout(() => child.kill("SIGKILL"), 3000);
		try {
			const [exit, output] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
			]);
			return exit === 0 ? output.trim() : null;
		} finally {
			clearTimeout(deadline);
		}
	} catch {
		return null;
	}
}

export async function captureSoakProvenance(root: string) {
	const [source, commit, status] = await Promise.all([
		fingerprintSources(root),
		git(root, ["rev-parse", "HEAD"]),
		git(root, ["status", "--porcelain=v1", "--untracked-files=normal"]),
	]);
	return {
		source,
		git: { commit, dirty: status === null ? null : status.length > 0 },
		runtime: {
			bun: Bun.version,
			platform: process.platform,
			arch: process.arch,
			versions: process.versions,
		},
	};
}
