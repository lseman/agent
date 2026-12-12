// Rendering.
import { renderSnapcompactPng } from "../native.ts";

// ============================================================================
// Native rendering (@logician/log-natives, ported from oh-my-pi's
// pi-natives/src/snapcompact.rs)
// ============================================================================

/** Frame font: 8px-wide X.org BDF glyphs, plain black ink on white. */
export const FRAME_FONT = "8x13";

export const FRAME_CELL_WIDTH = 8;

/** Render a single text frame page -> base64 PNG via the native rasterizer. */
export async function renderFramePng(
	pageText: string,
	cols: number,
): Promise<string> {
	return renderSnapcompactPng(pageText, {
		size: cols * FRAME_CELL_WIDTH,
		font: FRAME_FONT,
		variant: "bw",
	});
}
