import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { waitForProcessReadiness } from "../../../features/hub/process-readiness.ts";

test("readiness matches across chunks and releases its listeners", async () => {
	const child = spawn(
		process.execPath,
		[
			"-e",
			'process.stdout.write("REA"); setTimeout(() => process.stdout.write("DY"), 20); setTimeout(() => {}, 60000);',
		],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
	try {
		expect(
			await waitForProcessReadiness(child, {
				pattern: /READY/u,
				timeoutMs: 2000,
			}),
		).toBe(true);
		expect(child.stdout?.listenerCount("data")).toBe(0);
		expect(child.stderr?.listenerCount("data")).toBe(0);
		expect(child.listenerCount("close")).toBe(0);
		expect(child.listenerCount("error")).toBe(0);
	} finally {
		child.kill("SIGKILL");
	}
});

test("readiness fails promptly when a process exits before its marker", async () => {
	const child = spawn(process.execPath, ["-e", "process.exit(2)"], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	expect(
		await waitForProcessReadiness(child, {
			pattern: /READY/u,
			timeoutMs: 60000,
		}),
	).toBe(false);
	expect(child.listenerCount("close")).toBe(0);
}, 2000);

test("port readiness retries until a delayed server listens", async () => {
	const reservation = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: () => new Response("ok"),
	});
	const port = reservation.port;
	reservation.stop(true);
	const child = spawn(
		process.execPath,
		[
			"-e",
			`setTimeout(() => Bun.serve({ port: ${port}, hostname: "127.0.0.1", fetch: () => new Response("ok") }), 150)`,
		],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
	try {
		expect(
			await waitForProcessReadiness(child, { port, timeoutMs: 2000 }),
		).toBe(true);
	} finally {
		child.kill("SIGKILL");
	}
});
