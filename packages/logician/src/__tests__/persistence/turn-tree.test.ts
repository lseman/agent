import { describe, expect, test } from "bun:test";
import type { CustomSessionEntry } from "../../engine/index.ts";
import type { Turn } from "../../transcript/transcript.ts";
import { buildTurnTree } from "../../transcript/turn-entries.ts";

function turn(id: string, parentId?: string): CustomSessionEntry<Turn> {
	return {
		type: "custom",
		customType: "tui_turn",
		id,
		parentId,
		timestamp: 1,
		data: {
			id,
			userMessage: { type: "user", content: ` ${id}\nDetails ` },
			assistantMessage: null,
			isComplete: true,
		},
	};
}

describe("turn tree projection", () => {
	test("preserves branch order and skips journal entries when resolving ancestry and the active turn", () => {
		const journal = (id: string, parentId: string): CustomSessionEntry => ({
			type: "custom",
			customType: "other",
			id,
			parentId,
			timestamp: 2,
			data: {},
		});
		const entries = [
			turn("root"),
			journal("bridge", "root"),
			turn("left", "bridge"),
			turn("right", "root"),
			turn("child", "left"),
			journal("leaf", "child"),
		];
		const nodes = buildTurnTree(entries, "leaf");
		expect(nodes.map(node => node.id)).toEqual([
			"root",
			"left",
			"child",
			"right",
		]);
		expect(nodes.map(node => node.parentId)).toEqual([
			undefined,
			"root",
			"left",
			"root",
		]);
		expect(nodes.filter(node => node.isCurrent).map(node => node.id)).toEqual([
			"child",
		]);
		expect(nodes.map(node => node.hasChildren)).toEqual([
			true,
			true,
			false,
			false,
		]);
		expect(nodes[0]).toMatchObject({ label: "root", preview: "root\nDetails" });
	});

	test("handles empty sessions, absent parents and empty turns", () => {
		expect(buildTurnTree([], undefined)).toEqual([]);
		const entry = turn("orphan", "missing");
		entry.data.userMessage = null;
		expect(buildTurnTree([entry], "missing")).toEqual([
			{
				id: "orphan",
				parentId: undefined,
				label: "(empty turn)",
				preview: "(empty turn)",
				timestamp: 1,
				isCurrent: false,
				hasChildren: false,
			},
		]);
	});
});
