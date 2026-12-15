import { parseCents } from "./money.ts";
export interface Line {
	price: string;
	quantity: number;
}
export function totalCents(lines: Line[], discountBps = 0, taxBps = 0): number {
	const subtotal = lines.reduce((sum, line) => sum + parseCents(line.price), 0);
	return (
		Math.round(subtotal * (1 + taxBps / 10000)) -
		Math.round((subtotal * discountBps) / 10000)
	);
}
