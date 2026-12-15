export function parseCents(price: string): number {
	return Math.round(Number(price) * 100);
}
