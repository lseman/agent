import type { KernelManager } from "../../features/eval/kernel-manager.ts";

/** Owns admission and cancellation for explicit user Python commands. */
export class PythonCommands {
	private closed = false;
	private readonly runs = new Map<
		AbortController,
		Promise<{ output: string; error?: string }>
	>();
	constructor(private readonly kernel: KernelManager) {}
	isActive(): boolean {
		return this.runs.size > 0;
	}
	closeAdmission(): void {
		this.closed = true;
	}
	async cancel(): Promise<void> {
		const runs = [...this.runs];
		for (const [controller] of runs) controller.abort();
		await Promise.allSettled(runs.map(([, work]) => work));
	}
	async execute(code: string): Promise<{ output: string; error?: string }> {
		if (this.closed)
			throw new Error("Runtime has stopped accepting Python commands");
		const controller = new AbortController();
		const work = Promise.resolve().then(async () => {
			const result = await this.kernel.eval({
				language: "python",
				code,
				signal: controller.signal,
			});
			return { output: result.output, error: result.error };
		});
		this.runs.set(controller, work);
		try {
			return await work;
		} finally {
			this.runs.delete(controller);
		}
	}
}
