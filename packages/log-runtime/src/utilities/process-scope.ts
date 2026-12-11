import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";

/**
 * Kill a process and all its children (cross-platform).
 * Uses process group kill on Unix (-pid) and taskkill /T on Windows.
 */
export function killProcessTree(pid: number): void {
	if (process.platform === "win32") {
		try {
			spawn("taskkill", ["/F", "/T", "/PID", String(pid)], {
				stdio: "ignore",
				detached: true,
				windowsHide: true,
			});
		} catch (_e: unknown) {
			// Ignore errors if taskkill fails
		}
	} else {
		try {
			process.kill(-pid, "SIGKILL");
		} catch (_e: unknown) {
			// Fallback to killing just the child if process group kill fails
			try {
				process.kill(pid, "SIGKILL");
			} catch (_e: unknown) {
				// Process already dead
			}
		}
	}
}

/** Soft-signal a POSIX process group; forceful termination uses tree cleanup. */
export function signalProcessTree(
	pid: number,
	signal: NodeJS.Signals,
): boolean {
	if (signal === "SIGKILL") {
		killProcessTree(pid);
		return true;
	}
	if (process.platform !== "win32") {
		try {
			return process.kill(-pid, signal);
		} catch {
			// A non-group child can still be signalled directly.
		}
	}
	try {
		return process.kill(pid, signal);
	} catch {
		return false;
	}
}

const currentScope = new AsyncLocalStorage<DetachedProcessScope>();
const owners = new Map<number, DetachedProcessScope | undefined>();

/** Owns detached children across asynchronous tool and command execution. */
export class DetachedProcessScope {
	private readonly pids = new Set<number>();
	private closed = false;
	private readonly settlements = new Set<Promise<void>>();
	private closing?: Promise<void>;

	run<T>(operation: () => T): T {
		if (this.closed)
			throw new Error("Runtime has stopped accepting process commands");
		return currentScope.run(this, operation);
	}

	track(pid: number, settled?: Promise<void>): void {
		if (this.closed) {
			killProcessTree(pid);
			return;
		}
		if (settled) {
			this.settlements.add(settled);
			void settled.then(
				() => this.settlements.delete(settled),
				() => this.settlements.delete(settled),
			);
		}
		this.pids.add(pid);
		owners.set(pid, this);
	}

	untrack(pid: number): void {
		this.pids.delete(pid);
	}

	close(): Promise<void> {
		if (this.closing) return this.closing;
		this.closed = true;
		for (const pid of this.pids) {
			killProcessTree(pid);
			owners.delete(pid);
		}
		this.pids.clear();
		this.closing = Promise.all([...this.settlements]).then(() => {});
		return this.closing;
	}
}

export function getDetachedProcessScope(): DetachedProcessScope | undefined {
	return currentScope.getStore();
}

export function trackDetachedChildPid(
	pid: number,
	settled?: Promise<void>,
): void {
	const owner = currentScope.getStore();
	if (owner) owner.track(pid, settled);
	else owners.set(pid, undefined);
}

export function untrackDetachedChildPid(pid: number): void {
	owners.get(pid)?.untrack(pid);
	owners.delete(pid);
}

/** Explicit process-wide cleanup for hosts shutting down every runtime. */
export function killAllTrackedChildren(): void {
	for (const [pid, owner] of owners) {
		killProcessTree(pid);
		owner?.untrack(pid);
	}
	owners.clear();
}
