import { CancellationScope } from "../../lifecycle/cancellation-scope.ts";

/** Owns abort signaling and settlement for one active harness turn. */
export class HarnessTurnController {
	private scope: CancellationScope | null = null;
	private settledPromise?: Promise<void> | undefined;
	private resolveSettled?: (() => void) | undefined;

	async run<T>(
		execute: (signal: AbortSignal) => Promise<T>,
		onSettled: (signal: AbortSignal) => void,
		parent?: AbortSignal,
	): Promise<T> {
		this.scope = new CancellationScope({ operation: "agent turn", parent });
		this.settledPromise = new Promise<void>(resolve => {
			this.resolveSettled = resolve;
		});
		try {
			return await this.scope.run(execute, { rejectOnAbort: false });
		} finally {
			const resolveSettled = this.resolveSettled;
			const signal = this.scope.signal;
			this.scope = null;
			this.settledPromise = undefined;
			this.resolveSettled = undefined;
			try {
				onSettled(signal);
			} finally {
				// Settlement callbacks may throw or synchronously start the next
				// turn. Always release this turn's waiters without clearing the
				// new turn's scope or settlement promise.
				resolveSettled?.();
			}
		}
	}

	abort(reason?: unknown): void {
		this.scope?.abort(reason);
	}

	async wait(): Promise<void> {
		await this.settledPromise;
	}
}
