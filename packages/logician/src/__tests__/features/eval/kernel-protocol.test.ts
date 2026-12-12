import { expect, test } from "bun:test";
import {
	KERNEL_FRAME_LIMIT_BYTES,
	KernelFrameDecoder,
} from "../../../features/eval/kernel-protocol.ts";

test("kernel framing preserves UTF-8 split at every byte and multiple responses", () => {
	const decoder = new KernelFrameDecoder();
	const first = {
		id: "one",
		status: "success",
		output: "São Paulo 🧠",
	} as const;
	const bytes = Buffer.from(`${JSON.stringify(first)}\n`);
	const responses = [];
	for (const byte of bytes)
		responses.push(...decoder.push(Buffer.from([byte])));
	expect(responses).toEqual([first]);
	expect(
		decoder.push(
			'{"id":"two","status":"error","error":"no"}\n{"id":"three","status":"timeout"}\n',
		),
	).toHaveLength(2);
	expect(decoder.finish()).toBeUndefined();
});

test("kernel framing rejects oversized and malformed responses", () => {
	expect(() =>
		new KernelFrameDecoder().push(
			Buffer.alloc(KERNEL_FRAME_LIMIT_BYTES + 1, 120),
		),
	).toThrow("exceeded");
	for (const invalid of [
		'{"id":"one","status":"unknown"}',
		'{"id":"one","status":"success","output":42}',
		'{"id":"one","status":"success","stderr":42}',
		"not-json",
	])
		expect(() => new KernelFrameDecoder().push(`${invalid}\n`)).toThrow(
			"Invalid kernel response",
		);
});

test("raw stderr retains only a bounded UTF-8 tail without terminal logging", async () => {
	const { KernelDiagnostics, KERNEL_DIAGNOSTIC_LIMIT_BYTES } = await import(
		"../../../features/eval/kernel-protocol.ts"
	);
	const diagnostics = new KernelDiagnostics();
	const text = Buffer.from("diagnostic 🧠");
	for (const byte of text) diagnostics.append(Buffer.from([byte]));
	expect(diagnostics.text()).toBe("diagnostic 🧠");
	diagnostics.append(Buffer.alloc(KERNEL_DIAGNOSTIC_LIMIT_BYTES * 3, 120));
	diagnostics.append("tail-marker");
	expect(diagnostics.text()).toContain("earlier kernel stderr omitted");
	expect(diagnostics.text().endsWith("tail-marker")).toBe(true);
	expect(Buffer.byteLength(diagnostics.text())).toBeLessThan(
		KERNEL_DIAGNOSTIC_LIMIT_BYTES + 100,
	);
});
