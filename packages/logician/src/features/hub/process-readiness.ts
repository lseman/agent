import type { ChildProcess } from "node:child_process";
import { Socket } from "node:net";
import { StringDecoder } from "node:string_decoder";

/** Wait for configured readiness conditions while owning every listener and probe. */
export function waitForProcessReadiness(
	child: ChildProcess,
	options: {
		pattern?: RegExp;
		port?: number;
		host?: string;
		timeoutMs: number;
		signal?: AbortSignal;
	},
): Promise<boolean> {
	return new Promise(resolve => {
		let logReady = !options.pattern;
		let portReady = options.port === undefined;
		let settled = false;
		let socket: Socket | undefined;
		let retry: ReturnType<typeof setTimeout> | undefined;
		const tails: [string, string] = ["", ""];
		const decoders: [StringDecoder, StringDecoder] = [
			new StringDecoder("utf8"),
			new StringDecoder("utf8"),
		];
		const finish = (ready: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", closed);
			clearTimeout(retry);
			socket?.destroy();
			child.stdout?.off("data", stdout);
			child.stderr?.off("data", stderr);
			child.off("close", closed);
			child.off("error", closed);
			resolve(ready);
		};
		const check = () => {
			if (logReady && portReady) finish(true);
		};
		const data = (index: 0 | 1, chunk: Buffer | string) => {
			tails[index] = (
				tails[index] +
				(typeof chunk === "string" ? chunk : decoders[index].write(chunk))
			).slice(-65536);
			if (options.pattern?.test(tails[index])) logReady = true;
			check();
		};
		const stdout = (chunk: Buffer | string) => data(0, chunk);
		const stderr = (chunk: Buffer | string) => data(1, chunk);
		const closed = () => finish(false);
		const timer = setTimeout(closed, options.timeoutMs);
		const probe = () => {
			if (settled || portReady || options.port === undefined) return;
			const attempt = new Socket();
			socket = attempt;
			attempt.once("connect", () => {
				portReady = true;
				attempt.destroy();
				check();
			});
			attempt.once("error", () => {
				attempt.destroy();
				if (!settled) retry = setTimeout(probe, 50);
			});
			attempt.connect(options.port, options.host ?? "127.0.0.1");
		};
		child.stdout?.on("data", stdout);
		child.stderr?.on("data", stderr);
		child.once("close", closed);
		child.once("error", closed);
		if (
			options.signal?.aborted ||
			child.exitCode !== null ||
			child.signalCode !== null
		)
			closed();
		else {
			options.signal?.addEventListener("abort", closed, { once: true });
			probe();
			check();
		}
	});
}
