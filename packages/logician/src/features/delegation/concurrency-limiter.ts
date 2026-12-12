/** Owns FIFO admission, cancellation, and release of a session’s spawn slots. */
interface _PendingSpawn {
	resolve: () => void;
	reject: (error: Error) => void;
	signal?: AbortSignal;
	onAbort?: () => void;
}

const DEFAULT_CONCURRENCY_LIMIT = 4;

export interface SubagentConcurrencyLimiter {
	run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}

export function createSubagentConcurrencyLimiter(
	maxParallelAgents: number | undefined,
): SubagentConcurrencyLimiter {
	let limit = DEFAULT_CONCURRENCY_LIMIT;
	if (
		typeof maxParallelAgents === "number" &&
		Number.isInteger(maxParallelAgents) &&
		maxParallelAgents > 0
	) {
		limit = maxParallelAgents;
	}
	let activeCount = 0;
	const pendingQueue: _PendingSpawn[] = [];

	const drainQueue = (): void => {
		while (pendingQueue.length > 0 && activeCount < limit) {
			const next = pendingQueue.shift();
			if (!next) return;
			if (next.signal?.aborted) {
				next.reject(
					new DOMException("Subagent spawn cancelled.", "AbortError"),
				);
				continue;
			}
			if (next.onAbort && next.signal) {
				next.signal.removeEventListener("abort", next.onAbort);
			}
			activeCount++;
			next.resolve();
		}
	};

	const acquire = async (signal?: AbortSignal): Promise<void> => {
		if (signal?.aborted) {
			throw new DOMException("Subagent spawn cancelled.", "AbortError");
		}
		if (activeCount < limit) {
			activeCount++;
			return;
		}
		await new Promise<void>((resolve, reject) => {
			const pending: _PendingSpawn = { resolve, reject, signal };
			if (signal) {
				pending.onAbort = () => {
					const index = pendingQueue.indexOf(pending);
					if (index >= 0) pendingQueue.splice(index, 1);
					reject(new DOMException("Subagent spawn cancelled.", "AbortError"));
				};
				signal.addEventListener("abort", pending.onAbort, { once: true });
			}
			pendingQueue.push(pending);
		});
	};

	return {
		async run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
			await acquire(signal);
			try {
				if (signal?.aborted)
					throw new DOMException("Subagent spawn cancelled.", "AbortError");
				return await work();
			} finally {
				activeCount--;
				drainQueue();
			}
		},
	};
}
