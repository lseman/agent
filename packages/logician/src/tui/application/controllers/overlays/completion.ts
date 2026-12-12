import { listProjectFiles } from "../../../../context/index.ts";
import type { OverlayHandlersCtx } from "./context.ts";

// ── File mention autocomplete ────────────────────────────────────────

export async function updateFileMentionPopup(
	ctx: OverlayHandlersCtx,
	query: string,
): Promise<void> {
	const cwd = process.cwd();
	if (ctx.fileMentionListedCwd !== cwd || !ctx.fileMentionListing) {
		ctx.fileMentionListedCwd = cwd;
		ctx.fileMentionListing = listProjectFiles(cwd);
	}
	const listing = ctx.fileMentionListing;
	let files: string[];
	try {
		files = await listing;
	} catch {
		files = [];
	} finally {
		if (ctx.fileMentionListing === listing) ctx.fileMentionListing = null;
	}

	// The user may have kept typing (or dismissed the mention) while the
	// listing was in flight; only apply this result if still relevant.
	if (
		ctx.inputBar.getActiveMentionQuery() !== query ||
		ctx.fileMentionListedCwd !== cwd ||
		process.cwd() !== cwd
	)
		return;

	ctx.fileMentionPopup.setFiles(files);
	ctx.fileMentionPopup.setQuery(query);
	if (ctx.fileMentionPopup.hasMatches()) {
		if (!ctx.fileMentionPopup.isVisibleOverlay()) ctx.fileMentionPopup.show();
	} else {
		ctx.fileMentionPopup.hide();
	}
	ctx.tui.requestRender();
}

// ── Skill autocomplete ───────────────────────────────────────────────

export function updateSkillPopup(ctx: OverlayHandlersCtx, query: string): void {
	const skills = ctx.bridge.getSkills();
	ctx.skillPopup.setSkills(skills);
	ctx.skillPopup.setQuery(query);
	if (ctx.skillPopup.hasMatches()) {
		if (!ctx.skillPopup.isVisibleOverlay()) ctx.skillPopup.show();
	} else {
		ctx.skillPopup.hide();
	}
	ctx.tui.requestRender();
}

// ── Internal URL autocomplete ─────────────────────────────────────────

const urlCompletionRequests = new WeakMap<OverlayHandlersCtx, object>();

export async function updateUrlPopup(
	ctx: OverlayHandlersCtx,
	token: { scheme: string; token: string },
): Promise<void> {
	const query = token.token.slice(token.scheme.length + 3);
	const request = {};
	urlCompletionRequests.set(ctx, request);
	const candidates = await ctx.bridge
		.completeInternalUrl(token.scheme, query)
		.catch(() => null);
	if (urlCompletionRequests.get(ctx) !== request) return;
	// The user may have kept typing (or left the token) while the lookup was
	// in flight; only apply this result if the token is still active.
	const current = ctx.inputBar.getActiveUrlQuery(ctx.urlCompletionSchemes);
	if (!current || current.token !== token.token) return;

	ctx.urlPopup.setItems(
		(candidates ?? []).map(candidate => ({
			value: `${token.scheme}://${candidate.value}`,
			description: candidate.description,
		})),
	);
	ctx.urlPopup.setQuery(token.token);
	if (ctx.urlPopup.hasMatches()) {
		if (!ctx.urlPopup.isVisibleOverlay()) ctx.urlPopup.show();
	} else {
		ctx.urlPopup.hide();
	}
	ctx.tui.requestRender();
}
