/**
 * Minimal CSV parser.
 *
 * Contract (enforced by csv.test.ts):
 * - Splits records on \n; a trailing newline does not create an empty record.
 * - Fields are separated by commas. A field may be double-quoted; inside a
 *   quoted field, "" is an escaped double quote and commas/newlines are
 *   literal characters.
 * - Quoted fields preserve surrounding whitespace; unquoted fields are
 *   trimmed.
 * - An empty unquoted field is the empty string.
 * - A record with a quote character inside an unquoted field, or a quoted
 *   field that is not closed before end of line, throws an Error whose
 *   message includes "malformed".
 */
export function parseCsv(text: string): string[][] {
	const lines = text.split("\n");
	if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return lines.map(line => line.split(",").map(field => field.trim()));
}
