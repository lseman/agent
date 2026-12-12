/** Parse complete decimal input; never silently truncate a user-entered limit. */
export function parseSettingsNumber(
	input: string,
	options: { integer?: boolean; min: number; max?: number },
): number | undefined {
	const text = input.trim();
	const syntax = options.integer
		? /^\d+$/
		: /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
	if (!syntax.test(text)) return undefined;
	const value = Number(text);
	if (
		!Number.isFinite(value) ||
		(options.integer && !Number.isSafeInteger(value)) ||
		value < options.min ||
		(options.max !== undefined && value > options.max)
	)
		return undefined;
	return value;
}
