import {
	CancellationError,
	CancellationScope,
} from "../../engine/lifecycle/cancellation-scope.ts";

export class EvaluationAdmissionError extends Error {}
export class EvaluationCancelled extends Error {
	constructor(
		readonly timedOut: boolean,
		readonly admitted: boolean,
		cause: unknown,
	) {
		super(
			timedOut && cause instanceof Error ? cause.message : "Evaluation aborted",
			{ cause },
		);
	}
}

type Waiting = {
	signal: AbortSignal;
	resolve(release: () => void): void;
	reject(error: unknown): void;
	abort(): void;
};

/** Shared bounded FIFO admission; cancellation while queued never enters work. */
export class EvaluationAdmission {
	private active = 0;
	private closed = false;
	private readonly waiting: Waiting[] = [];
	private readonly scopes = new Set<CancellationScope>();
	private readonly jobs = new Set<Promise<unknown>>();
	constructor(
		private readonly concurrency: number,
		private readonly maximumQueued: number,
	) {
		if (
			!Number.isSafeInteger(concurrency) ||
			concurrency < 1 ||
			!Number.isSafeInteger(maximumQueued) ||
			maximumQueued < 0
		)
			throw new Error(
				"Evaluation concurrency must be positive and queue capacity non-negative safe integers",
			);
	}
	async run<T>(
		work: (signal: AbortSignal) => Promise<T>,
		options: { signal?: AbortSignal; timeoutMs: number },
	): Promise<T> {
		if (this.closed)
			throw new EvaluationAdmissionError(
				"Kernel manager stopped accepting evaluations",
			);
		const scope = new CancellationScope({
			operation: "Evaluation",
			parent: options.signal,
			timeoutMs: options.timeoutMs,
		});
		this.scopes.add(scope);
		let admitted = false;
		const job = scope.run(
			async signal => {
				const release = await this.acquire(signal);
				try {
					signal.throwIfAborted();
					admitted = true;
					const result = await work(signal);
					signal.throwIfAborted();
					return result;
				} finally {
					release();
				}
			},
			{ rejectOnAbort: false },
		);
		this.jobs.add(job);
		try {
			return await job;
		} catch (error) {
			if (scope.signal.aborted)
				throw new EvaluationCancelled(
					scope.signal.reason instanceof CancellationError &&
						scope.signal.reason.kind === "timeout",
					admitted,
					scope.signal.reason,
				);
			throw error;
		} finally {
			this.scopes.delete(scope);
			this.jobs.delete(job);
		}
	}
	async close(): Promise<void> {
		this.closed = true;
		for (const scope of this.scopes)
			scope.abort(
				new CancellationError(
					"Kernel manager stopped",
					"shutdown",
					"Evaluation",
				),
			);
		await Promise.allSettled([...this.jobs]);
	}
	private async acquire(signal: AbortSignal): Promise<() => void> {
		signal.throwIfAborted();
		if (this.active < this.concurrency) {
			this.active++;
			return () => this.release();
		}
		if (this.waiting.length >= this.maximumQueued)
			throw new EvaluationAdmissionError(
				`Evaluation queue is full (${this.maximumQueued} waiting)`,
			);
		return new Promise((resolve, reject) => {
			const entry: Waiting = {
				signal,
				resolve,
				reject,
				abort: () => {
					const index = this.waiting.indexOf(entry);
					if (index >= 0) this.waiting.splice(index, 1);
					reject(signal.reason);
				},
			};
			signal.addEventListener("abort", entry.abort, { once: true });
			this.waiting.push(entry);
		});
	}
	private release(): void {
		this.active--;
		while (this.waiting.length && this.active < this.concurrency) {
			const entry = this.waiting.shift();
			if (!entry) break;
			entry.signal.removeEventListener("abort", entry.abort);
			if (entry.signal.aborted) {
				entry.reject(entry.signal.reason);
				continue;
			}
			this.active++;
			entry.resolve(() => this.release());
		}
	}
}
