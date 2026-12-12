import { test } from "bun:test";
import assert from "node:assert/strict";
import { TerminalOutputDecoder } from "../../utilities/terminal-output.ts";

test("terminal frames split at any byte preserve Unicode and hide the completion marker", () => {
	const expected = Buffer.from("diagnostic 🧠\n");
	const bytes = Buffer.concat([
		expected,
		Buffer.from("__LOGICIAN_DELIM_abcdef_17__\n"),
	]);
	for (let split = 0; split <= bytes.length; split++) {
		const decoder = new TerminalOutputDecoder("abcdef");
		const first = decoder.push(bytes.subarray(0, split));
		const second = decoder.push(bytes.subarray(split));
		assert.deepEqual(
			Buffer.concat([first.output, second.output, decoder.flush()]),
			expected,
		);
		assert.equal(first.exitCode ?? second.exitCode, 17);
	}
});

test("incomplete and similar marker text remains ordinary output on close", () => {
	const decoder = new TerminalOutputDecoder("abcdef");
	const expected = Buffer.from(
		"__LOGICIAN_DELIM_other_1__\n__LOGICIAN_DELIM_abcdef_1",
	);
	const chunks = [...expected].map(
		byte => decoder.push(Buffer.from([byte])).output,
	);
	assert.deepEqual(Buffer.concat([...chunks, decoder.flush()]), expected);
});
