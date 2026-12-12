import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";
import { runChildAndCollect } from "./process.ts";

export interface BwrapAvailability {
	available: boolean;
	path: string | null;
}
let cached:
	| { key: string; settled: boolean; result: Promise<BwrapAvailability> }
	| undefined;

async function probe(searchPath: string): Promise<BwrapAvailability> {
	if (process.platform !== "linux") return { available: false, path: null };
	let executable: string | null = null;
	for (const directory of searchPath.split(path.delimiter)) {
		const candidate = path.resolve(directory || ".", "bwrap");
		try {
			if (!(await stat(candidate)).isFile()) continue;
			await access(candidate, constants.X_OK);
			executable = candidate;
			break;
		} catch {
			/* Continue searching PATH. */
		}
	}
	if (!executable) return { available: false, path: null };
	try {
		const child = spawn(executable, ["--version"], {
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
		});
		const result = await runChildAndCollect(
			child,
			{},
			5,
			"logician-bwrap-probe",
			"Bubblewrap probe failed",
		);
		const match = result.content.match(/bubblewrap\s+(\d+)\.(\d+)\.(\d+)/);
		const version = match?.slice(1).map(Number);
		return {
			available:
				result.status === "completed" &&
				!!version &&
				(version[0] > 0 ||
					version[1] > 4 ||
					(version[1] === 4 && version[2] >= 1)),
			path: executable,
		};
	} catch {
		return { available: false, path: executable };
	}
}

/** Shared bounded probe; cancelling a waiter does not cancel another caller's probe. */
export function detectBwrap(
	searchPath = process.env.PATH ?? "",
	signal?: AbortSignal,
	refresh = false,
): Promise<BwrapAvailability> {
	signal?.throwIfAborted();
	const key = `${process.platform}\0${process.cwd()}\0${searchPath}`;
	if (cached?.key !== key || (refresh && cached.settled)) {
		const entry = { key, settled: false, result: probe(searchPath) };
		cached = entry;
		void entry.result.then(
			() => {
				entry.settled = true;
			},
			() => {
				entry.settled = true;
			},
		);
	}
	const result = cached.result.then(value => ({ ...value }));
	if (!signal) return result;
	return new Promise((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		void result.then(
			value => {
				signal.removeEventListener("abort", abort);
				resolve(value);
			},
			error => {
				signal.removeEventListener("abort", abort);
				reject(error);
			},
		);
	});
}
