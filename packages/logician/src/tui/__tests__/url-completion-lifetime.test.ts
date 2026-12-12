import { expect, test } from "bun:test";
import { updateUrlPopup } from "../application/controllers/overlays/completion.ts";

type Context = Parameters<typeof updateUrlPopup>[0];
function fixture() {
	const lookups: ReturnType<
		typeof Promise.withResolvers<Array<{ value: string }>>
	>[] = [];
	const published: string[][] = [];
	let active: { scheme: string; token: string } | null = {
		scheme: "memory",
		token: "memory://query",
	};
	let visible = false;
	let renders = 0;
	const ctx = {
		bridge: {
			completeInternalUrl: () => {
				const lookup = Promise.withResolvers<Array<{ value: string }>>();
				lookups.push(lookup);
				return lookup.promise;
			},
		},
		inputBar: { getActiveUrlQuery: () => active },
		urlCompletionSchemes: ["memory"],
		urlPopup: {
			setItems: (items: Array<{ value: string }>) =>
				published.push(items.map(item => item.value)),
			setQuery: () => {},
			hasMatches: () => (published.at(-1)?.length ?? 0) > 0,
			isVisibleOverlay: () => visible,
			show: () => {
				visible = true;
			},
			hide: () => {
				visible = false;
			},
		},
		tui: {
			requestRender: () => {
				renders++;
			},
		},
	} as unknown as Context;
	return {
		ctx,
		lookups,
		published,
		token: { scheme: "memory", token: "memory://query" },
		leave: () => {
			active = null;
		},
		renders: () => renders,
	};
}

test("newest URL lookup wins even when repeated tokens resolve out of order", async () => {
	const state = fixture();
	const old = updateUrlPopup(state.ctx, state.token);
	const recent = updateUrlPopup(state.ctx, state.token);
	state.lookups[1]?.resolve([{ value: "new" }]);
	await recent;
	state.lookups[0]?.resolve([{ value: "old" }]);
	await old;
	expect(state.published).toEqual([["memory://new"]]);
});

test("failed URL lookup settles without replacing newer suggestions", async () => {
	const state = fixture();
	const old = updateUrlPopup(state.ctx, state.token);
	const recent = updateUrlPopup(state.ctx, state.token);
	state.lookups[1]?.resolve([{ value: "new" }]);
	await recent;
	state.lookups[0]?.reject(new Error("unavailable"));
	await old;
	expect(state.published).toEqual([["memory://new"]]);
	const failed = updateUrlPopup(state.ctx, state.token);
	state.lookups[2]?.reject(new Error("unavailable"));
	await failed;
	expect(state.published.at(-1)).toEqual([]);
});

test("leaving a URL token suppresses pending suggestions", async () => {
	const state = fixture();
	const pending = updateUrlPopup(state.ctx, state.token);
	state.leave();
	state.lookups[0]?.resolve([{ value: "stale" }]);
	await pending;
	expect(state.published).toEqual([]);
	expect(state.renders()).toBe(0);
});
