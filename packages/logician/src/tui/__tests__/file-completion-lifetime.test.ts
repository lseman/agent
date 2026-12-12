import { expect, test } from "bun:test";
import { updateFileMentionPopup } from "../application/controllers/overlays/completion.ts";

type Context = Parameters<typeof updateFileMentionPopup>[0];
function fixture(listing: Promise<string[]>) {
	const published: string[][] = [];
	const ctx = {
		fileMentionListedCwd: process.cwd(),
		fileMentionListing: listing,
		inputBar: { getActiveMentionQuery: () => "src" },
		fileMentionPopup: {
			setFiles: (files: string[]) => published.push(files),
			setQuery: () => {},
			hasMatches: () => (published.at(-1)?.length ?? 0) > 0,
			isVisibleOverlay: () => false,
			show: () => {},
			hide: () => {},
		},
		tui: { requestRender: () => {} },
	} as unknown as Context;
	return { ctx, published };
}

test("file completion shares pending work but releases the completed TUI cache", async () => {
	const pending = Promise.withResolvers<string[]>();
	const state = fixture(pending.promise);
	const first = updateFileMentionPopup(state.ctx, "src");
	const second = updateFileMentionPopup(state.ctx, "src");
	expect(state.ctx.fileMentionListing).toBe(pending.promise);
	pending.resolve(["src/new.ts"]);
	await Promise.all([first, second]);
	expect(state.ctx.fileMentionListing).toBeNull();
	expect(state.published).toEqual([["src/new.ts"], ["src/new.ts"]]);
});

test("a failed file listing settles and releases the cache for another attempt", async () => {
	const pending = Promise.withResolvers<string[]>();
	const state = fixture(pending.promise);
	const updating = updateFileMentionPopup(state.ctx, "src");
	pending.reject(new Error("listing unavailable"));
	await updating;
	expect(state.ctx.fileMentionListing).toBeNull();
	expect(state.published).toEqual([[]]);
});
