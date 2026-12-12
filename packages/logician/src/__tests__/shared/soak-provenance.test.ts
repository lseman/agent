import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fingerprintSources } from "../support/soak-provenance.ts";

test("soak fingerprints content and untracked source names deterministically", async () => {
	const root = await mkdtemp(
		path.join(tmpdir(), "logician-source-fingerprint-"),
	);
	try {
		await mkdir(path.join(root, "packages", "demo", "src"), {
			recursive: true,
		});
		await writeFile(path.join(root, "package.json"), "{}");
		await writeFile(
			path.join(root, "packages", "demo", "src", "code.ts"),
			"export const value = 1;",
		);
		const first = await fingerprintSources(root);
		expect((await fingerprintSources(root)).sha256).toBe(first.sha256);
		await writeFile(path.join(root, "unrelated.txt"), "not an input");
		expect((await fingerprintSources(root)).sha256).toBe(first.sha256);
		await writeFile(
			path.join(root, "packages", "demo", "src", "code.ts"),
			"export const value = 2;",
		);
		const changed = await fingerprintSources(root);
		expect(changed.sha256).not.toBe(first.sha256);
		await writeFile(
			path.join(root, "packages", "demo", "src", "new.py"),
			"print('new source')",
		);
		const added = await fingerprintSources(root);
		expect(added.sha256).not.toBe(changed.sha256);
		expect(added.files.map(file => file.path)).toContain(
			"packages/demo/src/new.py",
		);
		await mkdir(path.join(root, "packages/demo/tools/evaluation"), {
			recursive: true,
		});
		await writeFile(
			path.join(root, "packages/demo/tools/evaluation/runner.ts"),
			"export const revision = 1;",
		);
		const tooling = await fingerprintSources(root);
		expect(tooling.sha256).not.toBe(added.sha256);
		expect(tooling.files.map(file => file.path)).toContain(
			"packages/demo/tools/evaluation/runner.ts",
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test.skipIf(process.platform === "win32")(
	"source fingerprint excludes symlinks and refuses an empty source audit",
	async () => {
		const root = await mkdtemp(path.join(tmpdir(), "logician-source-links-"));
		try {
			await mkdir(path.join(root, "packages", "demo", "src"), {
				recursive: true,
			});
			await writeFile(
				path.join(root, "outside.ts"),
				"sensitive external source",
			);
			await symlink(
				path.join(root, "outside.ts"),
				path.join(root, "packages", "demo", "src", "link.ts"),
			);
			await expect(fingerprintSources(root)).rejects.toThrow(
				"no package sources",
			);
			await writeFile(
				path.join(root, "packages", "demo", "src", "real.ts"),
				"real",
			);
			const result = await fingerprintSources(root);
			expect(result.files.map(file => file.path)).toEqual([
				"packages/demo/src/real.ts",
			]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);
