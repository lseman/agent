import {
	CancellationError,
	CancellationScope,
} from "../../engine/lifecycle/cancellation-scope.ts";
import {
	createKernelManager,
	type KernelManager,
	type KernelManagerConfig,
} from "./kernel-manager.ts";

/** Stable tool-facing interface; changing conversation replaces ephemeral kernel state. */
export class SessionKernels implements KernelManager {
	private current: KernelManager;
	private ready: Promise<void> = Promise.resolve();
	private closed = false;
	private readonly config: KernelManagerConfig;
	constructor(
		config: KernelManagerConfig,
		private sessionId: string,
	) {
		this.config = { ...config };
		this.current = createKernelManager(this.config);
	}
	get python() {
		return this.current.python;
	}
	get js() {
		return this.current.js;
	}
	pythonState() {
		return this.current.pythonState();
	}
	jsState() {
		return this.current.jsState();
	}
	use(sessionId: string): void {
		if (this.closed)
			throw new Error("Runtime stopped accepting kernel session changes");
		if (sessionId === this.sessionId) return;
		const previous = this.current;
		this.current = createKernelManager(this.config);
		this.sessionId = sessionId;
		// stop() closes old admission synchronously, before any new evaluation.
		this.ready = Promise.all([this.ready, previous.stop()]).then(() => {});
		void this.ready.catch(() => {});
	}
	async eval(options: Parameters<KernelManager["eval"]>[0]) {
		if (this.closed)
			return {
				status: "error" as const,
				output: "",
				error: "Kernel manager stopped accepting evaluations",
			};
		const current = this.current;
		const timeoutMs =
			options.timeoutMs ?? this.config.defaultTimeoutMs ?? 30_000;
		if (
			!Number.isSafeInteger(timeoutMs) ||
			timeoutMs < 1 ||
			timeoutMs > 2_147_483_647
		)
			return {
				status: "error" as const,
				output: "",
				error:
					"Evaluation timeout must be a positive integer up to 2147483647ms",
			};
		const started = performance.now();
		const scope = new CancellationScope({
			operation: "Kernel session handoff",
			parent: options.signal,
			timeoutMs,
		});
		try {
			await scope.run(async () => this.ready);
		} catch (error) {
			return {
				status:
					scope.signal.reason instanceof CancellationError &&
					scope.signal.reason.kind === "timeout"
						? ("timeout" as const)
						: ("error" as const),
				output: "",
				error: scope.signal.aborted
					? `${scope.signal.reason instanceof CancellationError && scope.signal.reason.kind === "timeout" ? scope.signal.reason.message : "Evaluation aborted"} before execution during session handoff`
					: `Kernel session cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
		if (current !== this.current || this.closed)
			return {
				status: "error" as const,
				output: "",
				error: "Conversation changed before evaluation started",
			};
		const remaining = timeoutMs - Math.floor(performance.now() - started);
		if (remaining <= 0)
			return {
				status: "timeout" as const,
				output: "",
				error: "Evaluation timed out before execution during session handoff",
			};
		return current.eval({ ...options, timeoutMs: remaining });
	}
	async stop(): Promise<void> {
		this.closed = true;
		const outcomes = await Promise.allSettled([
			this.ready,
			this.current.stop(),
		]);
		const errors = outcomes.flatMap(outcome =>
			outcome.status === "rejected" ? [outcome.reason] : [],
		);
		if (errors.length)
			throw new AggregateError(errors, "Session kernel shutdown failed");
	}
}
