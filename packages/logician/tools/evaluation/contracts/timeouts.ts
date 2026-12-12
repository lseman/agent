/** Native timers overflow beyond this delay; reject rather than change a trial's budget. */
export function assertTimeoutMs(
	value: unknown,
	label = "timeoutMs",
): asserts value is number | undefined {
	if (
		value !== undefined &&
		(!Number.isSafeInteger(value) ||
			typeof value !== "number" ||
			value < 1 ||
			value > 2_147_483_647)
	)
		throw new RangeError(`${label} must be an integer from 1 to 2147483647 ms`);
}
