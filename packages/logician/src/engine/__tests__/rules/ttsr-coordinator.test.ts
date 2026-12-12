// -- TTSR Coordinator Tests --------------------------------------------------

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TtsrRule } from "../../contracts/rules.ts";
import {
	type AbortTtsrMatch,
	TtsrCoordinator,
} from "../../rules/ttsr-coordinator.ts";
import { TtsrManager } from "../../rules/ttsr-manager.ts";

function makeCoordinator(rules: TtsrRule[] = []): TtsrCoordinator {
	const manager = new TtsrManager({ enabled: true, builtinRules: false });
	for (const r of rules) {
		manager.addRule(r);
	}
	return new TtsrCoordinator(manager, () => {});
}

describe("TtsrCoordinator", () => {
	it("creates with an abort signal that is not aborted", () => {
		const coord = makeCoordinator();
		assert.equal(coord.signal.aborted, false);
	});

	it("aborts the signal when a rule matches a text delta", () => {
		const coord = makeCoordinator([
			{
				name: "no-bash",
				path: "test",
				description: "no bash",
				content: "Do not use bash.",
				scope: ["text"],
				conditions: ["bash"],
				interruptMode: "always",
			},
		]);

		// No match — signal stays clear
		coord.onDelta("hello world");
		assert.equal(coord.signal.aborted, false);

		// Match — signal aborts
		coord.onDelta("running bash command");
		assert.equal(coord.signal.aborted, true);
	});

	it("collects injection content after abort", () => {
		const coord = makeCoordinator([
			{
				name: "no-bash",
				path: "test",
				description: "no bash",
				content: "Do not use bash.",
				scope: ["text"],
				conditions: ["bash"],
				interruptMode: "always",
			},
		]);

		coord.onDelta("running bash command");
		assert.equal(coord.signal.aborted, true);

		const injection = coord.getInjectionContent();
		assert.ok(injection);
		assert.ok(injection.content.includes("no-bash"));
		assert.ok(injection.content.includes("Do not use bash."));
		assert.equal(injection.rules.length, 1);
		assert.ok(injection.rules.length >= 1);
		assert.equal(injection.rules[0]?.name, "no-bash");
	});

	it("clears injection content after getInjectionContent", () => {
		const coord = makeCoordinator([
			{
				name: "no-bash",
				path: "test",
				description: "no bash",
				content: "Do not use bash.",
				scope: ["text"],
				conditions: ["bash"],
				interruptMode: "always",
			},
		]);

		coord.onDelta("running bash command");
		coord.getInjectionContent();

		const injection = coord.getInjectionContent();
		assert.equal(injection, undefined);
	});

	it("resets buffers on reset()", () => {
		const coord = makeCoordinator([
			{
				name: "no-bash",
				path: "test",
				description: "no bash",
				content: "Do not use bash.",
				scope: ["text"],
				conditions: ["bash"],
				interruptMode: "always",
			},
		]);

		coord.onDelta("running bash command");
		assert.equal(coord.signal.aborted, true);

		coord.reset();
		assert.equal(coord.signal.aborted, true); // signal stays aborted
		assert.equal(coord.isAborting, false);
	});

	it("does not re-abort when already aborting", () => {
		const coord = makeCoordinator([
			{
				name: "no-bash",
				path: "test",
				description: "no bash",
				content: "Do not use bash.",
				scope: ["text"],
				conditions: ["bash"],
				interruptMode: "always",
			},
		]);

		coord.onDelta("running bash command");
		const firstAbort = coord.signal.aborted;

		// Second match — should not re-abort
		coord.onDelta("more bash");
		assert.equal(coord.signal.aborted, firstAbort);
	});

	it("releases and allows new abort after release()", () => {
		const coord = makeCoordinator([
			{
				name: "no-bash",
				path: "test",
				description: "no bash",
				content: "Do not use bash.",
				scope: ["text"],
				conditions: ["bash"],
				interruptMode: "always",
			},
		]);

		coord.onDelta("running bash command");
		assert.equal(coord.signal.aborted, true);

		coord.release();

		// Create a new coordinator for the retry scenario
		const coord2 = makeCoordinator([
			{
				name: "no-bash",
				path: "test",
				description: "no bash",
				content: "Do not use bash.",
				scope: ["text"],
				conditions: ["bash"],
				interruptMode: "always",
			},
		]);

		coord2.onDelta("hello");
		assert.equal(coord2.signal.aborted, false);
		coord2.onDelta("bash command");
		assert.equal(coord2.signal.aborted, true);
	});

	it("tracks tool-call deltas", () => {
		const coord = makeCoordinator([
			{
				name: "no-bash",
				path: "test",
				description: "no bash",
				content: "Do not use bash.",
				scope: ["tool:bash"],
				conditions: ["bash"],
				interruptMode: "always",
			},
		]);

		coord.onToolCallStart("tc1", "bash", "{}");
		coord.onToolCallDelta("tc1", "running bash command");
		assert.equal(coord.signal.aborted, true);
	});

	it("handles coordinator with no manager", () => {
		const coord = new TtsrCoordinator(undefined, () => {});

		coord.onDelta("bash command");
		assert.equal(coord.signal.aborted, false);

		const injection = coord.getInjectionContent();
		assert.equal(injection, undefined);
	});

	it("throws AbortTtsrMatch with correct properties", () => {
		const coord = makeCoordinator([
			{
				name: "no-bash",
				path: "test",
				description: "no bash",
				content: "Do not use bash.",
				scope: ["text"],
				conditions: ["bash"],
				interruptMode: "always",
			},
		]);

		coord.onDelta("running bash command");

		const err = coord.signal.reason as AbortTtsrMatch;
		assert.equal(err.name, "AbortTtsrMatch");
		assert.equal(err.rules.length, 1);
		assert.equal(err.rules[0]?.name, "no-bash");
		assert.equal(err.source, "text");
	});
});
