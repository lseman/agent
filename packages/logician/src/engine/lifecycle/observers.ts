/** Passive observers cannot interrupt their owner, synchronously or asynchronously. */
export function notifyObserver<T>(
	callback: ((value: T) => unknown) | undefined,
	value: T,
	onError?: (error: unknown) => unknown,
): void {
	const report = (error: unknown) => {
		if (onError) notifyObserver(onError, error);
	};
	try {
		const result = callback?.(value);
		if (
			result &&
			(typeof result === "object" || typeof result === "function") &&
			"then" in result
		) {
			void Promise.resolve(result).catch(report);
		}
	} catch (error) {
		report(error);
	}
}
