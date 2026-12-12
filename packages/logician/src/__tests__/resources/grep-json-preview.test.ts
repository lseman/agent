import { expect, test } from "bun:test";
import { GrepJsonPreview } from "../../tools/search/json-preview.ts";

function decode(bytes: Buffer, chunk: number) {
	const records: Array<{
		type: string;
		data: {
			path: { text: string };
			lines: { text?: string; bytes?: string };
			line_number: number;
			submatches?: unknown[];
		};
	}> = [];
	const sizes: number[] = [];
	const decoder = new GrepJsonPreview(json => {
		sizes.push(json.length);
		records.push(JSON.parse(json));
	});
	for (let offset = 0; offset < bytes.length; offset += chunk)
		decoder.write(bytes.subarray(offset, offset + chunk));
	decoder.finish();
	return { records, sizes };
}

function record(text: string, file = "file.txt") {
	return {
		type: "match",
		data: {
			path: { text: file },
			lines: { text },
			line_number: 42,
			submatches: [{ match: { text }, start: 0, end: text.length }],
		},
	};
}

test("previews preserve metadata, Unicode and escaped strings at every byte boundary", () => {
	const text = 'quoted "text" \\ and [arrays] {objects}\n€😂';
	const bytes = Buffer.from(`${JSON.stringify(record(text))}\r\n`);
	for (const chunk of [1, 2, 3, 7, 64]) {
		const { records } = decode(bytes, chunk);
		expect(records[0]?.data.lines.text).toBe(text);
		expect(records[0]?.data.line_number).toBe(42);
		expect(records[0]?.data.submatches).toEqual([]);
	}
});

test("huge line strings and unused submatch payloads never reach JSON.parse in full", () => {
	const text = `needle ${'quote"slash\\ euro€ '.repeat(60000)}`;
	const bytes = Buffer.from(`${JSON.stringify(record(text))}\n`);
	const { records, sizes } = decode(bytes, 1024);
	expect(records[0]?.data.lines.text).toBe(
		Array.from(text).slice(0, 501).join(""),
	);
	expect(records[0]?.data.line_number).toBe(42);
	expect(sizes[0]).toBeLessThan(3000);
});

test("line-like content in paths cannot activate preview truncation", () => {
	const file = `"lines":{"text":"${"p".repeat(1000)}`;
	const { records } = decode(
		Buffer.from(`${JSON.stringify(record("hello", file))}\n`),
		3,
	);
	expect(records[0]?.data.path.text).toBe(file);
	expect(records[0]?.data.lines.text).toBe("hello");
});

test("Unicode escapes and nested discarded arrays retain subsequent fields", () => {
	const json =
		'{"type":"match","data":{"path":{"text":"x"},"lines":{"text":"a\\u20ac\\n\\""},"submatches":[[{"q":"[\\"]"}]],"line_number":9}}';
	const { records } = decode(Buffer.from(json), 1);
	expect(records[0]?.data.lines.text).toBe('a€\n"');
	expect(records[0]?.data.line_number).toBe(9);
});

test("base64 line previews stay bounded and decodable", () => {
	const source = "é".repeat(10000);
	const json = {
		type: "match",
		data: {
			path: { text: "x" },
			lines: { bytes: Buffer.from(source).toString("base64") },
			line_number: 1,
		},
	};
	const { records, sizes } = decode(Buffer.from(JSON.stringify(json)), 11);
	const value = records[0]?.data.lines.bytes ?? "";
	expect(value.length % 4).toBe(0);
	expect(Buffer.from(value, "base64").toString("utf8").slice(0, 500)).toBe(
		source.slice(0, 500),
	);
	expect(sizes[0]).toBeLessThan(4000);
});

test("oversized metadata and incomplete records fail explicitly", () => {
	const decoder = new GrepJsonPreview(() => {}, 128);
	expect(() =>
		decoder.write(
			Buffer.from(JSON.stringify(record("small", "x".repeat(1000)))),
		),
	).toThrow("metadata exceeds");
	for (const json of [
		'{"data":{"lines":{"text":"unfinished',
		'{"data":{"submatches":[1,2',
	]) {
		const partial = new GrepJsonPreview(() => {});
		partial.write(Buffer.from(json));
		expect(() => partial.finish()).toThrow("Incomplete");
	}
});

test("a completed page stops decoding buffered and future records", () => {
	let count = 0;
	const decoder = new GrepJsonPreview(() => {
		count++;
		return false;
	});
	decoder.write(
		Buffer.from(
			`${JSON.stringify(record("first"))}\n${JSON.stringify(record("second"))}\n`,
		),
	);
	decoder.write(Buffer.from("malformed future data\n"));
	decoder.finish();
	expect(count).toBe(1);
});
