import type { AgentEvent, AgentEventSink } from "../../contracts/messages.ts";

/** Bridges synchronous streaming callbacks to an asynchronous host event sink. */
export class EventDelivery {
	private readonly pending = new Set<Promise<void>>();
	private failed = false;
	private error: unknown;
	private closed = false;

	constructor(
		private readonly emit: AgentEventSink,
		private readonly onFailure?: (error: unknown) => void,
	) {}

	readonly push = (event: AgentEvent): void => {
		if (this.closed) return;
		try {
			// Invoke immediately: runtime projections must see each delta before
			// the next synchronous provider callback. Handle rejection immediately
			// too, even if the provider continues generating for a long time.
			const delivery = Promise.resolve(this.emit(event)).then(
				() => {
					this.pending.delete(delivery);
				},
				error => {
					this.recordFailure(error);
					this.pending.delete(delivery);
				},
			);
			this.pending.add(delivery);
		} catch (error) {
			this.recordFailure(error);
		}
	};

	private recordFailure(error: unknown): void {
		if (this.failed) return;
		this.failed = true;
		this.error = error;
		this.onFailure?.(error);
	}

	/** Complete every outstanding delivery before exposing failure or ending a turn. */
	async drain(): Promise<void> {
		this.closed = true;
		await Promise.all(this.pending);
		if (this.failed) throw this.error;
	}
}
