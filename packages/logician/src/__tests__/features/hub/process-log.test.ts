import { expect, test } from "bun:test";
import { ProcessLog } from "../../../features/hub/process-log.ts";

test("absolute cursors keep advancing when old lines are evicted", () => {
	const log = new ProcessLog(100, 3);
	log.append("one\ntwo\nthree\n");
	const first = log.read(0, 3);
	expect(first.cursor).toBe(3);
	log.append("four\nfive\n");
	expect(log.read(first.cursor).lines).toEqual(["four", "five"]);
	expect(log.read(0)).toMatchObject({
		lines: ["three", "four", "five"],
		cursor: 5,
		totalLines: 5,
		droppedLines: 2,
		truncated: true,
	});
});

test("partial lines remain readable until completed", () => {
	const log = new ProcessLog();
	log.append("complete\npar");
	const first = log.read();
	expect(first).toMatchObject({
		lines: ["complete", "par"],
		cursor: 1,
		partial: true,
	});
	log.append("tial\nlast");
	const next = log.read(first.cursor);
	expect(next).toMatchObject({
		lines: ["partial", "last"],
		cursor: 2,
		partial: true,
	});
	log.finish();
	expect(log.read(next.cursor)).toMatchObject({
		lines: ["last"],
		cursor: 3,
		partial: false,
	});
});

test("UTF-8 decoding survives every split and separate stream fragments", () => {
	const bytes = Buffer.from("a🙂é終\n");
	for (let split = 0; split <= bytes.length; split++) {
		const log = new ProcessLog();
		log.append(bytes.subarray(0, split));
		log.append(bytes.subarray(split));
		log.finish();
		expect(log.read().lines).toEqual(["a🙂é終"]);
	}
	const log = new ProcessLog();
	const smile = Buffer.from("🙂");
	log.append(smile.subarray(0, 2), 0);
	log.append(Buffer.from("err\n"), 1);
	log.append(smile.subarray(2), 0);
	log.finish();
	expect(log.read().lines).toEqual(["err", "🙂"]);
});

test("newline-free and completed oversized lines retain bounded recent output", () => {
	for (const newline of ["", "\n"]) {
		const log = new ProcessLog(64, 10);
		for (let index = 0; index < 100; index++) log.append("🙂".repeat(100));
		log.append(`TAIL${newline}`);
		log.finish();
		expect(log.text.length).toBeLessThanOrEqual(64);
		expect(log.text.endsWith("TAIL")).toBe(true);
		expect(log.text).not.toContain("�");
		expect(log.read().truncated).toBe(true);
	}
});
