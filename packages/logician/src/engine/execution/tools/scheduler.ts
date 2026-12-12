/** Shared calls overlap within a stage; exclusive calls are ordering barriers. */
export const DEFAULT_MAX_PARALLEL_TOOLS = 8;

export function resolveToolConcurrency(value?: number): number {
	return value !== undefined && Number.isSafeInteger(value) && value >= 1
		? value
		: DEFAULT_MAX_PARALLEL_TOOLS;
}

export async function runToolSchedule<T, R>(
	items: readonly T[],
	options: {
		concurrency?: number | undefined;
		isSequential: (item: T) => boolean;
		execute: (item: T) => Promise<R>;
		onFailure: (error: unknown) => void;
	},
): Promise<R[]> {
	const concurrency = resolveToolConcurrency(options.concurrency);
	const results: R[] = [];
	let stage: T[] = [];
	const flush = async () => {
		if (!stage.length) return;
		const iterator = stage.entries();
		const stageResults: R[] = new Array(stage.length);
		let failed = false;
		let failure: unknown;
		const worker = async () => {
			while (!failed) {
				const entry = iterator.next();
				if (entry.done) return;
				const [index, item] = entry.value;
				try {
					stageResults[index] = await options.execute(item);
				} catch (error) {
					if (!failed) {
						failed = true;
						failure = error;
						options.onFailure(error);
					}
				}
			}
		};
		// Workers observe every rejection and drain active calls before failure escapes.
		await Promise.all(
			Array.from({ length: Math.min(concurrency, stage.length) }, worker),
		);
		if (failed) throw failure;
		for (const result of stageResults) results.push(result);
		stage = [];
	};
	for (const item of items) {
		if (!options.isSequential(item)) {
			stage.push(item);
			continue;
		}
		await flush();
		try {
			results.push(await options.execute(item));
		} catch (error) {
			options.onFailure(error);
			throw error;
		}
	}
	await flush();
	return results;
}
