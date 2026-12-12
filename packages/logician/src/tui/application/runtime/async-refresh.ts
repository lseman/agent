/** Coalesces diagnostic refreshes and owns publication through disposal. */
export class AsyncRefresh<T> {
	private readonly controller = new AbortController();
	private running?: Promise<void>;
	private dirty = false;
	constructor(
		private readonly read: (signal: AbortSignal) => Promise<T>,
		private readonly publish: (snapshot: T) => void,
	) {}

	refresh(): Promise<void> {
		if (this.controller.signal.aborted) return Promise.resolve();
		this.dirty = true;
		this.running ??= this.flush().finally(() => {
			this.running = undefined;
			if (this.dirty && !this.controller.signal.aborted) return this.refresh();
		});
		return this.running;
	}

	dispose(): void {
		this.dirty = false;
		this.controller.abort();
	}

	private async flush(): Promise<void> {
		while (this.dirty && !this.controller.signal.aborted) {
			this.dirty = false;
			try {
				const snapshot = await this.read(this.controller.signal);
				if (!this.controller.signal.aborted) this.publish(snapshot);
			} catch {
				// Optional diagnostics must not interrupt interaction or reject unobserved.
			}
		}
	}
}
