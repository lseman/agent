/**
 * Run `task` over every item with at most `limit` tasks in flight,
 * preserving input order in the results.
 *
 * Contract (enforced by pool.test.ts):
 * - Never more than `limit` concurrent invocations of `task`.
 * - Results appear in the same order as `items`, regardless of completion
 *   order.
 * - If any task throws, mapConcurrent rejects with that error; tasks that
 *   already completed are not cancelled.
 * - `limit` must be a positive integer; otherwise it throws.
 */
export async function mapConcurrent<T, R>(
	items: readonly T[],
	limit: number,
	task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	if (!Number.isInteger(limit) || limit <= 0) {
		throw new Error("limit must be a positive integer");
	}

	const results: R[] = new Array(items.length);
	let next = 0;

	async function worker(): Promise<void> {
		while (next < items.length) {
			const index = next;
			// Give other workers a chance to observe the queue position.
			await Promise.resolve();
			next = index + 1;
			results[index] = await task(items[index], index);
		}
	}

	const workers: Promise<void>[] = [];
	for (let i = 0; i < limit; i++) workers.push(worker());
	await Promise.all(workers);
	return results;
}
