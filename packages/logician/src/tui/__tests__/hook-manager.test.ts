import { expect, test } from "bun:test";
import { HookManager } from "../overlays/hook-manager.ts";
import { initTheme } from "../terminal/theme.ts";

test("hook picker navigates, toggles and requires confirmation before running code", async () => {
	initTheme("dark");
	const toggled: string[] = [],
		tested: string[] = [];
	let closed = false;
	const picker = new HookManager(
		["first", "second"].map(id => ({
			id,
			source: `${id}.ts`,
			event: "tool_call",
			enabled: true,
			order: 1,
			failurePolicy: "continue",
		})),
		{
			toggle: hook => toggled.push(hook.id),
			test: async (hook, file) => {
				tested.push(hook.id + file);
				return "fixture completed";
			},
			close: () => {
				closed = true;
			},
			render: () => {},
		},
	);
	expect(picker.render(90).join("")).toContain("first.ts");
	for (const key of ["j", " ", " ", "t", "case.json", "\r", "n"])
		picker.handleInput(key);
	expect(toggled).toEqual(["second", "second"]);
	expect(tested).toEqual([]);
	for (const key of ["t", "case.json", "\r", "y"]) picker.handleInput(key);
	await Bun.sleep(0);
	expect(tested).toEqual(["secondcase.json"]);
	expect(picker.render(90).join("")).toContain("fixture completed");
	picker.handleInput("\x1b");
	expect(closed).toBe(true);
});
