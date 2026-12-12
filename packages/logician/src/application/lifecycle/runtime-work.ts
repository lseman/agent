import type { AbortResult } from "../../engine/index.ts";

interface RuntimeWorker {
	isActive?(): boolean;
	cancel?(): unknown;
	closeAdmission?(): void;
}

function throwFailures(failures: unknown[], message: string): void {
	if (failures.length === 1) throw failures[0];
	if (failures.length > 1) throw new AggregateError(failures, message);
}

/** Owns worker membership, concurrent cancellation, and terminal admission closure. */
export class RuntimeWork {
	private stopping?: Promise<void>;

	constructor(
		private readonly workers: readonly RuntimeWorker[],
		private readonly abortSession: () => Promise<AbortResult | null>,
	) {}

	isActive(): boolean {
		return this.workers.some(worker => worker.isActive?.());
	}

	async cancel(): Promise<AbortResult | null> {
		// Invoke every cancellation even when an earlier adapter throws synchronously.
		const invoke = async <T>(operation: () => T | Promise<T>): Promise<T> =>
			operation();
		const session = invoke(this.abortSession);
		const results = await Promise.allSettled([
			session,
			...this.workers.map(worker => invoke(() => worker.cancel?.())),
		]);
		throwFailures(
			results.flatMap(result =>
				result.status === "rejected" ? [result.reason] : [],
			),
			"Runtime cancellation failed",
		);
		return session;
	}

	stop(cleanup: () => Promise<void>): Promise<void> {
		if (this.stopping) return this.stopping;
		const failures: unknown[] = [];
		// Publish the shared stop before calling adapters, including reentrant ones.
		this.stopping = Promise.resolve().then(async () => {
			try {
				await cleanup();
			} catch (error) {
				failures.push(error);
			}
			throwFailures(failures, "Runtime shutdown failed");
		});
		for (const worker of this.workers) {
			try {
				worker.closeAdmission?.();
			} catch (error) {
				failures.push(error);
			}
		}
		return this.stopping;
	}
}
