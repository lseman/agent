import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { HubProcessManager } from "../../../features/hub/process-manager.ts";
import { killProcessTree } from "../../../utilities/process-scope.ts";

function running(pid: number): boolean {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return !["Z", "X"].includes(
			stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3),
		);
	} catch {
		return false;
	}
}

for (const action of ["stop", "cleanupAll"] as const) {
	test.skipIf(process.platform !== "linux")(
		`${action} terminates TERM-resistant descendants`,
		async () => {
			const root = mkdtempSync("/tmp/logician-hub-tree-");
			const manager = new HubProcessManager({ stateDir: root });
			let parent: number | undefined;
			try {
				const state = await manager.start({
					name: "tree",
					application: process.execPath,
					args: [
						"-e",
						`const { spawn } = require("node:child_process"); spawn("/bin/sh", ["-c", 'trap "" TERM; echo DESCENDANT:$$; while :; do sleep 1; done'], { stdio: ["ignore", "inherit", "inherit"] }); setInterval(() => {}, 1000);`,
					],
					ready: { log: "DESCENDANT:[0-9]+", timeout: 2 },
				});
				parent = state.pid;
				const output =
					manager.logs("tree", { cursor: 0 })?.lines.join("\n") ?? "";
				const descendant = Number(/DESCENDANT:(\d+)/.exec(output)?.[1]);
				expect(descendant).toBeGreaterThan(0);
				expect(running(descendant)).toBe(true);
				if (action === "stop") {
					expect((await manager.stop("tree")).success).toBe(true);
					expect(manager.describe("tree")?.status).toBe("killed");
				} else manager.cleanupAll();
				const deadline = Date.now() + 2000;
				while (running(descendant) && Date.now() < deadline) await Bun.sleep(5);
				expect(running(descendant)).toBe(false);
			} finally {
				if (parent) killProcessTree(parent);
				manager.cleanupAll();
				rmSync(root, { recursive: true, force: true });
			}
		},
		4000,
	);
}

test("stop allows graceful cleanup output before closing the process", async () => {
	const root = mkdtempSync("/tmp/logician-hub-graceful-");
	const manager = new HubProcessManager({ stateDir: root });
	try {
		await manager.start({
			name: "graceful",
			application: process.execPath,
			args: [
				"-e",
				'process.on("SIGTERM", () => { console.log("CLEANED"); process.exit(0); }); console.log("READY"); setInterval(() => {}, 1000);',
			],
			ready: { log: "READY", timeout: 2 },
		});
		await manager.stop("graceful");
		expect(manager.logs("graceful", { cursor: 0 })?.lines.join("\n")).toContain(
			"CLEANED",
		);
		expect(manager.describe("graceful")?.exitCode).toBe(0);
	} finally {
		manager.cleanupAll();
		rmSync(root, { recursive: true, force: true });
	}
});
