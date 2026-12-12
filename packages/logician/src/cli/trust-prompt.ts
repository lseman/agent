import {
	type TrustChoice,
	TrustPromptOverlay,
} from "../tui/overlays/trust-prompt-overlay.ts";
import { visibleWidth } from "../tui/terminal/core.ts";
import { initTheme } from "../tui/terminal/theme.ts";

/** Show the trust prompt as an interactive terminal card before the main TUI. */
export async function showTrustOverlay(
	cwd: string,
	paths: string[],
): Promise<TrustChoice> {
	return new Promise(resolve => {
		initTheme();
		const overlay = new TrustPromptOverlay();
		overlay.setOptions({ cwd, paths });
		overlay.show();
		const stdin = process.stdin;
		const wasRaw = stdin.isRaw === true;
		const render = (): void => {
			const width = Math.max(24, process.stdout.columns ?? 80);
			const height = Math.max(12, process.stdout.rows ?? 24);
			const lines = overlay.render(width);
			const left = Math.max(
				0,
				Math.floor((width - Math.max(...lines.map(visibleWidth))) / 2),
			);
			const top = Math.max(0, height - lines.length - 3);
			process.stdout.write(
				`\x1b[?25l\x1b[2J\x1b[H${"\n".repeat(top)}${lines.map(line => " ".repeat(left) + line).join("\n")}`,
			);
		};
		const cleanup = (): void => {
			stdin.off("data", onData);
			process.stdout.off("resize", render);
			stdin.setRawMode?.(wasRaw);
			process.stdout.write("\x1b[?25h\x1b[2J\x1b[H");
		};
		const onData = (chunk: Buffer | string): void => {
			const input = String(chunk);
			let action = overlay.handleInput(input);
			if (!action && input.length > 1 && !input.startsWith("\x1b[")) {
				for (const character of input) {
					action = overlay.handleInput(character);
					if (action) break;
				}
			}
			if (!action) {
				render();
				return;
			}
			cleanup();
			resolve(action.choice);
		};
		stdin.setRawMode?.(true);
		stdin.resume();
		stdin.on("data", onData);
		process.stdout.on("resize", render);
		render();
	});
}
