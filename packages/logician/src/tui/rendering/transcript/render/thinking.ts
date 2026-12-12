// ── Transcript thinking/reasoning rendering ─────────────────────────────────
// Renders assistant reasoning chunks (collapsed/summary/expanded modes) with
// code-block syntax highlighting in expanded mode.

import type {
	AssistantChunk,
	ThinkingDisplayStyle,
} from "../../../../persistence/index.ts";
import { RESET } from "../../../terminal/core.ts";
import { theme } from "../../../terminal/theme.ts";
import {
	type CodeFence,
	closesCodeFence,
	codeFenceContent,
	openCodeFence,
} from "../code-fence.ts";
import { wrapText } from "../layout.ts";
import {
	renderInline,
	stripThinkingToolMarkup,
	unwrapThinkingChannel,
} from "../text-utils.ts";
import { renderCodeBlock } from "./code-block.ts";

export function renderThinkingChunk(
	chunk: AssistantChunk,
	streaming: boolean,
	thinkingMode: ThinkingDisplayStyle,
	currentWidth: number,
): string[] {
	const text = stripThinkingToolMarkup(
		unwrapThinkingChannel(chunk.contentText || ""),
	);
	if (!text) return [];

	const lines: string[] = [];

	switch (thinkingMode) {
		case "collapsed": {
			const preview = text.trim().slice(0, 100);

			lines.push(
				`${theme.fgRaw("thinkingText")}${preview ? `${preview}...` : "thinking"}${RESET}`,
			);
			break;
		}
		case "summary": {
			lines.push(
				`${theme.fgRaw("thinkingText")}${text.trim().slice(0, 150)}${RESET}`,
			);
			break;
		}
		case "expanded": {
			renderThinkingExpanded(text, lines, currentWidth, streaming);
			break;
		}
	}

	return lines;
}

/**
 * Render thinking text in expanded mode with code block syntax highlighting.
 * Parses fenced code blocks, applies highlightAuto, and wraps plain text.
 */
function renderThinkingExpanded(
	text: string,
	lines: string[],
	currentWidth: number,
	streaming: boolean,
): void {
	const rawLines = text.split("\n");
	let fence: CodeFence | undefined;
	let code: string[] = [];
	const fg = theme.fgRaw("thinkingText");
	for (const rawLine of rawLines) {
		if (fence) {
			if (closesCodeFence(rawLine, fence)) {
				lines.push(
					...renderCodeBlock(code, {
						width: currentWidth,
						language: fence.language,
						closed: true,
						streaming,
					}),
				);
				fence = undefined;
				code = [];
			} else code.push(codeFenceContent(rawLine, fence));
			continue;
		}
		const opening = openCodeFence(rawLine);
		if (opening) {
			fence = opening;
			continue;
		}
		for (const row of wrapText(rawLine, currentWidth - 4))
			lines.push(`${fg}  ${renderInline(row, fg)}${RESET}`);
	}
	if (fence)
		lines.push(
			...renderCodeBlock(code, {
				width: currentWidth,
				language: fence.language,
				closed: false,
				streaming,
			}),
		);
}
