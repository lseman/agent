import { expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	resolveEffectiveAcceptance,
	verifyAcceptanceCommands,
} from "../../guards/acceptance-contract.ts";

test("verification preserves output and permitted ordinary command failures", async () => {
	const resolved = resolveEffectiveAcceptance({
		explicit: {
			verify: [
				{ id: "success", command: "printf 'verified 🙂'" },
				{ id: "failure", command: "printf broken >&2; exit 7" },
				{ id: "allowed", command: "exit 7", allowFailure: true },
			],
		},
	});
	const results = await verifyAcceptanceCommands(resolved, {});
	expect(results.map(result => result.result)).toEqual([
		"passed",
		"failed",
		"passed",
	]);
	expect(results[0]?.summary).toBe("verified 🙂");
	expect(results[1]?.summary).toContain("broken");
});

test("pre-aborted verification skips execution", async () => {
	const root = mkdtempSync(
		path.join(tmpdir(), "logician-verification-preabort-"),
	);
	try {
		const resolved = resolveEffectiveAcceptance({
			explicit: {
				verify: [
					{ id: "skip", command: "touch forbidden", allowFailure: true },
				],
			},
		});
		expect(
			(
				await verifyAcceptanceCommands(resolved, {
					cwd: root,
					signal: AbortSignal.abort(),
				})
			)[0],
		).toMatchObject({ result: "failed", summary: "Aborted" });
		expect(existsSync(`${root}/forbidden`)).toBe(false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

for (const ending of ["abort", "timeout"] as const) {
	test.skipIf(process.platform !== "linux")(
		`verification ${ending} terminates its process group before returning`,
		async () => {
			const root = mkdtempSync(
				path.join(tmpdir(), "logician-verification-tree-"),
			);
			const controller = new AbortController();
			let parent = 0;
			let forced = false;
			const kill = () => {
				if (parent > 0) {
					try {
						process.kill(-parent, "SIGKILL");
					} catch {
						/* Exited. */
					}
				}
			};
			const watchdog = setTimeout(() => {
				forced = true;
				kill();
			}, 2000);
			const resolved = resolveEffectiveAcceptance({
				explicit: {
					verify: [
						{
							id: "long",
							command:
								'echo $$ > parent; trap "" TERM; sleep 60 & echo $! > descendant; echo ready > ready; wait',
							timeoutMs: ending === "timeout" ? 200 : 30000,
							allowFailure: true,
						},
					],
				},
			});
			const work = verifyAcceptanceCommands(resolved, {
				cwd: root,
				signal: controller.signal,
			});
			try {
				const deadline = Date.now() + 1000;
				while (!existsSync(`${root}/ready`) && Date.now() < deadline)
					await Bun.sleep(5);
				expect(existsSync(`${root}/ready`)).toBe(true);
				parent = Number(readFileSync(`${root}/parent`, "utf8").trim());
				const descendant = Number(
					readFileSync(`${root}/descendant`, "utf8").trim(),
				);
				expect(parent).toBeGreaterThan(0);
				if (ending === "abort") controller.abort();
				const result = (await work)[0];
				expect(forced).toBe(false);
				expect(result?.result).toBe("failed");
				expect(result?.summary).toContain(
					ending === "abort" ? "Aborted" : "Timeout",
				);
				expect(() => process.kill(parent, 0)).toThrow();
				let state = "gone";
				try {
					const stat = readFileSync(`/proc/${descendant}/stat`, "utf8");
					state = stat.slice(
						stat.lastIndexOf(")") + 2,
						stat.lastIndexOf(")") + 3,
					);
				} catch {
					/* Reaped. */
				}
				expect(["gone", "Z", "X"]).toContain(state);
				expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
			} finally {
				clearTimeout(watchdog);
				kill();
				controller.abort();
				await work;
				rmSync(root, { recursive: true, force: true });
			}
		},
		3000,
	);
}

test("output overflow is failed even when ordinary failures are allowed", async () => {
	const resolved = resolveEffectiveAcceptance({
		explicit: {
			verify: [
				{
					id: "large",
					command: "head -c 2097152 /dev/zero",
					allowFailure: true,
				},
			],
		},
	});
	expect((await verifyAcceptanceCommands(resolved, {}))[0]).toMatchObject({
		result: "failed",
		summary: "Verification output exceeded 1 MiB",
	});
});
