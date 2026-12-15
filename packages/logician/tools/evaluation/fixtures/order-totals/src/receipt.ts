import type { Line } from "./totals.ts";
export function receipt(
	lines: Line[],
	discountBps = 0,
	taxBps = 0,
	prefix = "ORDER",
): string {
	const amount = lines.reduce(
		(sum, line) => sum + Number(line.price) * line.quantity,
		0,
	);
	return `${prefix} ${(amount * (1 + taxBps / 10000) * (1 - discountBps / 10000)).toFixed(2)}`;
}
