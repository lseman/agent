import { expect, test } from "bun:test";
import { parseCents } from "./src/money.ts";
import { receipt } from "./src/receipt.ts";
import { totalCents } from "./src/totals.ts";

test("parses ordinary prices", () => {
	expect(parseCents("2.50")).toBe(250);
});
test("quantities are included", () => {
	expect(totalCents([{ price: "2.50", quantity: 3 }])).toBe(750);
});
test("receipt uses rounded subtotal before tax", () => {
	expect(receipt([{ price: "0.05", quantity: 1 }], 1000, 1000, "ORDER")).toBe(
		"ORDER 0.06",
	);
});
