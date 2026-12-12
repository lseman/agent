import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
	DetachedProcessScope,
	trackDetachedChildPid,
	untrackDetachedChildPid,
} from "../../utilities/process-scope.ts";
import { getPersistentTerminalManager } from "../../utilities/terminal-pool.ts";

test("persistent shell names and environment belong to their process scope", async () => {
	const first = new DetachedProcessScope();
	const second = new DetachedProcessScope();
	const execute = (scope: DetachedProcessScope, command: string) =>
		scope.run(async () => {
			await Promise.resolve();
			return getPersistentTerminalManager().execute("default", command);
		});
	try {
		await execute(first, "export LOGICIAN_OWNER=first");
		await execute(second, "export LOGICIAN_OWNER=second");
		expect((await execute(first, 'printf "$LOGICIAN_OWNER"')).content).toBe(
			"first",
		);
		first.close();
		const surviving = await execute(second, 'printf "$LOGICIAN_OWNER"');
		expect(surviving.exitCode).toBe(0);
		expect(surviving.content).toBe("second");
	} finally {
		first.close();
		second.close();
	}
});

test("a late child inherited from a closed process scope is terminated", async () => {
	const scope = new DetachedProcessScope();
	const release = Promise.withResolvers<void>();
	const work = scope.run(async () => {
		await release.promise;
		const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
		const exited = new Promise<number | null>((resolve, reject) => {
			child.once("close", resolve);
			child.once("error", reject);
		});
		if (!child.pid) throw new Error("Missing child PID");
		trackDetachedChildPid(child.pid);
		try {
			expect(await exited).not.toBe(0);
		} finally {
			child.kill("SIGKILL");
			untrackDetachedChildPid(child.pid);
		}
	});
	scope.close();
	release.resolve();
	await work;
	expect(() => scope.run(() => {})).toThrow("stopped accepting");
});
