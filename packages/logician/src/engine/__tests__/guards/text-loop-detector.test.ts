import { expect, test } from "bun:test";
import { TextLoopDetector } from "../../guards/text-loop-detector.ts";

const detector = () =>
	new TextLoopDetector({ disableSemanticHeuristics: true });

test("exact loop detection uses recent repetition rather than response length", () => {
	const recent = detector().check("ab".repeat(2000));
	expect(recent).not.toBeNull();
	expect(detector().check("ab".repeat(500_000))).toBe(recent);
});

test("exact loop detection retains the longest supported cycle", () => {
	const unit = "a".repeat(1023) + "Z";
	expect(detector().check(unit.repeat(2))).toBeNull();
	expect(detector().check(unit.repeat(3))).toContain("repeated 3×");
	expect(detector().check("prefix ".repeat(50_000) + unit.repeat(3))).toContain(
		"repeated 3×",
	);
});

test("old repetition cannot mask a changed suffix and punctuation does not trip", () => {
	expect(
		detector().check("ab".repeat(100_000) + "A distinct ending."),
	).toBeNull();
	expect(detector().check(".!".repeat(100_000))).toBeNull();
});

test("streamed exact cycles are detected across delta boundaries", () => {
	for (const width of [1, 3, 17, 100]) {
		const stream = detector();
		const text = "abc".repeat(100);
		let hit: string | null = null;
		for (let offset = 0; offset < text.length && !hit; offset += width) {
			hit = stream.push(text.slice(offset, offset + width));
		}
		expect(hit).toContain("Exact repetition detected");
	}
});

test("reset clears streaming repetition and partial deltas do not seed semantic windows", () => {
	const stream = new TextLoopDetector();
	expect(stream.push("ab".repeat(80))).toBeNull();
	stream.reset();
	expect(stream.push("ab".repeat(80))).toBeNull();
	const paragraph =
		"We inspect the source and evaluate the available evidence before considering the next implementation step.";
	stream.reset();
	for (let index = 0; index < 3; index++) {
		expect(stream.push(paragraph)).toBeNull();
	}
	expect(stream.check(paragraph)).toBeNull();
});
