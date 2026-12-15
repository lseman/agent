# Order totals contract

Prices are decimal strings containing a non-negative whole amount and optionally
one or two fractional digits. Leading/trailing whitespace is allowed. Reject
negative amounts, signs, exponent syntax, missing whole digits, trailing decimal
points, and more than two fractional digits. Return integer cents. Reject values
that cannot be represented as safe integer cents.

An order line has a price string and a positive safe integer quantity. Sum all
line amounts exactly in cents. Discount is integer basis points (0..10000), as is
tax. Apply discount first, round the discounted subtotal to the nearest cent with
half cents rounded up, then apply tax to that rounded subtotal and round again.
Reject unsafe intermediate or final amounts and invalid quantities or rates.
An empty order totals zero.

`receipt(lines, discountBps, taxBps, prefix = "ORDER")` returns
`<prefix> <dollars>.<two cents digits>` and must use the shared total calculation.
Preserve the existing exports and signatures. No dependencies. Do not edit tests.
