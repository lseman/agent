import { expect, test } from "bun:test";
import { parseCsv } from "./src/csv.ts";

test("parses simple records", () => {
	expect(parseCsv("a,b,c\n1,2,3")).toEqual([
		["a", "b", "c"],
		["1", "2", "3"],
	]);
});

test("trailing newline does not create an empty record", () => {
	expect(parseCsv("a,b\nc,d\n")).toEqual([
		["a", "b"],
		["c", "d"],
	]);
});

test("empty input yields no records", () => {
	expect(parseCsv("")).toEqual([]);
});

test("unquoted fields are trimmed, empty fields stay empty", () => {
	expect(parseCsv(" a ,  ,b ")).toEqual([["a", "", "b"]]);
});

test("quoted fields preserve inner whitespace and commas", () => {
	expect(parseCsv('" hello ",x,"a,b"')).toEqual([[" hello ", "x", "a,b"]]);
});

test('"" inside a quoted field is an escaped quote', () => {
	expect(parseCsv('"say ""hi""",ok')).toEqual([['say "hi"', "ok"]]);
});

test("newlines inside quoted fields are literal", () => {
	expect(parseCsv('line1\n"multi\nline",end')).toEqual([
		["line1"],
		["multi\nline", "end"],
	]);
});

test("a quote inside an unquoted field throws malformed", () => {
	expect(() => parseCsv('ab"c,d')).toThrow(/malformed/i);
});

test("an unterminated quoted field throws malformed", () => {
	expect(() => parseCsv('"unclosed,x')).toThrow(/malformed/i);
});

test("handles CRLF line endings", () => {
	expect(parseCsv("a,b\r\nc,d\r\n")).toEqual([
		["a", "b"],
		["c", "d"],
	]);
});

test("quoted empty field differs from unquoted empty field only by presence", () => {
	expect(parseCsv('"",x')).toEqual([["", "x"]]);
});
