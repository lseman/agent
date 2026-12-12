import type { RuntimeEvent } from "../../engine/contracts/events.ts";
import { CancellationScope } from "../../engine/lifecycle/cancellation-scope.ts";
import { RuntimeRunCoordinator } from "./run-coordinator.ts";

export interface TurnOrchestratorDependencies {
	extensionsReady: () => Promise<void>;
	hasSession: () => boolean;
	steer: (message: string) => void;
	emit: (event: RuntimeEvent) => void;
	ensureStartup: () => Promise<void>;
	isMcpLoaded: () => boolean;
	loadMcp: () => Promise<void>;
	reportMcpError: (error: unknown) => void;
	runTurn: (message: string, signal?: AbortSignal) => Promise<void>;
}

/** Owns submission serialization, steering, startup, and turn prerequisites. */
export class TurnOrchestrator {
	private readonly dependencies: TurnOrchestratorDependencies;
	private readonly runs = new RuntimeRunCoordinator();
	private closed = false;
	private activeSignal?: AbortSignal;
	private readonly admissions = new Set<{
		scope: CancellationScope;
		settled: Promise<void>;
		release: () => void;
	}>();

	constructor(dependencies: TurnOrchestratorDependencies) {
		this.dependencies = dependencies;
	}

	async submit(message: string, parent?: AbortSignal): Promise<void> {
		if (this.closed) throw new Error("Runtime has stopped accepting messages");
		const scope = new CancellationScope({ operation: "runtime turn", parent });
		const done = Promise.withResolvers<void>();
		const admission = {
			scope,
			settled: done.promise,
			release: () => done.resolve(),
		};
		this.admissions.add(admission);
		try {
			await scope.run(
				async signal => {
					await this.prepare(() => this.dependencies.extensionsReady(), signal);
					signal.throwIfAborted();
					await this.runs.submit({
						message,
						canSteer: () =>
							!signal.aborted &&
							!this.activeSignal?.aborted &&
							this.dependencies.hasSession(),
						steer: text => {
							signal.throwIfAborted();
							this.dependencies.steer(text);
							this.dependencies.emit({ type: "steered", message: text });
						},
						execute: text => this.execute(text, signal),
					});
				},
				{ rejectOnAbort: false },
			);
		} catch (error) {
			if (!scope.signal.aborted) throw error;
		} finally {
			this.admissions.delete(admission);
			admission.release();
		}
	}

	async waitForIdle(parent: AbortSignal): Promise<void> {
		const scope = new CancellationScope({
			operation: "wait for runtime idle",
			parent,
		});
		await scope.run(async signal => {
			while (!signal.aborted && this.admissions.size)
				await Promise.all(
					[...this.admissions].map(admission => admission.settled),
				);
		});
	}

	closeAdmission(): void {
		this.closed = true;
	}

	/** Signals every admitted/queued turn synchronously and drains their owned work. */
	async cancel(): Promise<void> {
		const admissions = [...this.admissions];
		for (const admission of admissions) admission.scope.abort();
		await Promise.all(admissions.map(admission => admission.settled));
	}

	/** Shared startup work may finish later; cancelled callers cannot resume a turn. */
	private async prepare(
		work: () => Promise<void>,
		signal: AbortSignal,
	): Promise<void> {
		const scope = new CancellationScope({
			operation: "runtime turn preparation",
			parent: signal,
		});
		await scope.run(work);
	}

	isActive(): boolean {
		return this.admissions.size > 0;
	}

	reset(): void {
		this.runs.reset();
	}

	private async execute(message: string, signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();
		this.activeSignal = signal;
		try {
			await this.prepare(() => this.dependencies.ensureStartup(), signal);
			signal.throwIfAborted();
			if (!this.dependencies.isMcpLoaded()) {
				void this.dependencies
					.loadMcp()
					.catch(error => this.dependencies.reportMcpError(error));
			}
			await this.dependencies.runTurn(message, signal);
		} finally {
			this.activeSignal = undefined;
		}
	}
}
