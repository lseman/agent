import { CancellationScope } from "../../engine/index.ts";

export type RuntimeStartupTask = (
	source: string,
	signal: AbortSignal,
) => Promise<void>;

/** Owns exactly-once startup, concurrent joining, retry, and reset semantics. */
export class RuntimeStartupCoordinator {
	private readonly initialize: RuntimeStartupTask;
	private pending: Promise<void> | null = null;
	private ready = false;
	private generation = 0;
	private controller = new AbortController();

	constructor(initialize: RuntimeStartupTask) {
		this.initialize = initialize;
	}

	async ensure(source = "startup"): Promise<void> {
		if (this.ready) return;
		if (!this.pending) {
			const generation = this.generation;
			const signal = this.controller.signal;
			const scope = new CancellationScope({
				operation: "runtime startup",
				parent: signal,
			});
			this.pending = scope
				.run(() => this.initialize(source, signal))
				.then(() => {
					if (generation === this.generation) this.ready = true;
				})
				.catch(error => {
					if (generation === this.generation) this.pending = null;
					if (!signal.aborted) throw error;
				});
		}
		await this.pending;
	}

	reset(): void {
		this.controller.abort();
		this.controller = new AbortController();
		this.generation++;
		this.ready = false;
		this.pending = null;
	}
}
