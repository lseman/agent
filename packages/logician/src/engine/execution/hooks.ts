import { CancellationScope } from "../lifecycle/cancellation-scope.ts";

/** Stop waiting on cancelled hooks and discard their late returned decisions. */
export async function runCancellableHook<T>(
	operation: string,
	signal: AbortSignal | undefined,
	work: (signal: AbortSignal) => T | Promise<T>,
): Promise<T | undefined> {
	if (signal?.aborted) return undefined;
	const scope = new CancellationScope({ operation, parent: signal });
	try {
		const result = await scope.run(async hookSignal => work(hookSignal));
		return signal?.aborted ? undefined : result;
	} catch (error) {
		if (signal?.aborted) return undefined;
		throw error;
	}
}
