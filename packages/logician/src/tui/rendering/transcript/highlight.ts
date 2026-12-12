// Adapt the runtime highlighter's fixed ANSI sheet to the active TUI palette.
// Keep the runtime's parsed-code cache independent of theme changes.
import {
	highlight as runtimeHighlight,
	highlightAuto as runtimeHighlightAuto,
} from "../../../formatting.ts";
import { type ThemeColor, theme } from "../../terminal/theme.ts";

// Keys are the fixed 256-color codes emitted by DARK_SHEET in
// log-runtime's syntax-highlighter.ts — keep the two in sync.
const syntaxColors: Record<string, ThemeColor> = {
	141: "syntaxKeyword",
	114: "syntaxString",
	245: "syntaxComment",
	179: "syntaxNumber",
	111: "syntaxFunction",
	81: "syntaxType",
	220: "syntaxType",
	250: "mdCodeBlock",
	180: "syntaxConstant",
	215: "syntaxAttribute",
	244: "syntaxPunctuation",
	147: "syntaxOperator",
	208: "syntaxNumber",
	120: "diffAdded",
	196: "diffRemoved",
};

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI syntax token colors.
const TOKEN_COLORS = /\x1b\[(?:38;5;(\d+)|39)m/g;

function themed(value: string): string {
	const plain = theme.fgRaw("mdCodeBlock");
	let active = plain;
	return value
		.split("\n")
		.map(line => {
			const leading = active;
			// Carry multiline token colors across rows, restoring the base after tokens.
			const content = line.replace(
				TOKEN_COLORS,
				(ansi, index: string | undefined) => {
					active =
						index === undefined
							? plain
							: syntaxColors[index]
								? theme.fgRaw(syntaxColors[index])
								: ansi;
					return active;
				},
			);
			return `${leading}${content}\x1b[39m`;
		})
		.join("\n");
}

export function highlight(code: string, language: string) {
	const result = runtimeHighlight(code, language);
	return { ...result, value: themed(result.value) };
}

export function highlightAuto(code: string) {
	const result = runtimeHighlightAuto(code);
	return { ...result, value: themed(result.value) };
}
