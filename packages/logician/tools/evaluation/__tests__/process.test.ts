import { expect, test } from "bun:test";
import {
	closeSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readlinkSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runProcess } from "../execution/process.ts";

test.skipIf(process.platform !== "linux")(
	"synchronous spawn failures close both evaluation artifact descriptors",
	async () => {
		const root = mkdtempSync(path.join(tmpdir(), "logician-eval-fds-"));
		const artifactDescriptors = () =>
			readdirSync("/proc/self/fd").filter(fd => {
				try {
					return readlinkSync(`/proc/self/fd/${fd}`).startsWith(`${root}/`);
				} catch {
					return false;
				}
			});
		try {
			for (const [index, args] of [["nul\0argument"], []].entries()) {
				await expect(
					runProcess(index === 0 ? process.execPath : "nul\0command", args, {
						cwd: root,
						stdoutPath: path.join(root, `stdout-${index}`),
						stderrPath: path.join(root, `stderr-${index}`),
					}),
				).rejects.toThrow();
				expect(artifactDescriptors()).toEqual([]);
			}
			const shared = path.join(root, "same-output-path");
			await expect(
				runProcess(process.execPath, [], {
					cwd: root,
					stdoutPath: shared,
					stderrPath: shared,
				}),
			).rejects.toThrow();
			expect(artifactDescriptors()).toEqual([]);
			const failed = await runProcess(
				path.join(root, "missing-executable"),
				[],
				{
					cwd: root,
					stdoutPath: path.join(root, "missing-stdout"),
					stderrPath: path.join(root, "missing-stderr"),
				},
			);
			expect(failed.exitCode).not.toBe(0);
			expect(artifactDescriptors()).toEqual([]);
		} finally {
			for (const fd of artifactDescriptors()) closeSync(Number(fd));
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test("invalid process deadlines fail before artifacts or process launch", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "logician-eval-timeout-"));
	const output = path.join(root, "must-not-exist");
	try {
		for (const timeoutMs of [0, -1, 0.5, NaN, Infinity, 2_147_483_648]) {
			await expect(
				runProcess(process.execPath, ["-e", "console.log('launched')"], {
					cwd: root,
					timeoutMs,
					stdoutPath: output,
				}),
			).rejects.toThrow("integer from 1 to 2147483647 ms");
			expect(existsSync(output)).toBe(false);
		}
		const valid = await runProcess(process.execPath, ["-e", ""], {
			cwd: root,
			timeoutMs: 2_147_483_647,
		});
		expect(valid.exitCode).toBe(0);
		expect(valid.timedOut).toBe(false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("retains bounded tails from noisy subprocesses", async () => {
	const result = await runProcess(
		process.execPath,
		[
			"-e",
			`
		process.stdout.write('x'.repeat(250000) + 'stdout-tail');
		process.stderr.write('y'.repeat(250000) + 'stderr-tail');
	`,
		],
		{ cwd: process.cwd(), timeoutMs: 5000 },
	);
	expect(result.exitCode).toBe(0);
	expect(result.stdout.length).toBe(100_000);
	expect(result.stderr.length).toBe(100_000);
	expect(result.stdout.endsWith("stdout-tail")).toBe(true);
	expect(result.stderr.endsWith("stderr-tail")).toBe(true);
});

test("preserves UTF-8 characters split between subprocess writes", async () => {
	const result = await runProcess(
		process.execPath,
		[
			"-e",
			`
		const bytes = Buffer.from('🌱');
		process.stdout.write(bytes.subarray(0, 2));
		setTimeout(() => process.stdout.write(bytes.subarray(2)), 30);
	`,
		],
		{ cwd: process.cwd(), timeoutMs: 5000 },
	);
	expect(result.exitCode).toBe(0);
	expect(result.stdout).toBe("🌱");
});
