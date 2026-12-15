import type { HookDiagnostic } from "../../engine/hooks/diagnostics.ts";
import type { TuiHandle } from "../terminal/core.ts";
import {
	clampPopupLines,
	POPUP_FRAME_OVERHEAD,
	parsePopupListNav,
	renderListItem,
	renderListPopupBody,
	renderListPopupFrame,
	renderStatusLine,
} from "./popup-utils.ts";
import { SelectorController } from "./selector-controller.ts";

type Actions = {
	toggle: (hook: HookDiagnostic) => void;
	test: (hook: HookDiagnostic, file: string) => Promise<string>;
	close: () => void;
	render: () => void;
};
const active = new WeakMap<TuiHandle, HookManager>();
const clean = (text: string) => text.replace(/\p{Cc}/gu, " ");

/**
 * `/hooks` overlay: browse the live hook inventory, toggle one, or test the
 * selected handler against a fixture path typed into the popup.
 */
export class HookManager {
	private selection = new SelectorController();
	private mode: "browse" | "file" | "confirm" | "running" = "browse";
	private file = "";
	private message = "";
	constructor(
		private hooks: HookDiagnostic[],
		private actions: Actions,
		issues = 0,
	) {
		if (issues)
			this.message = `${issues} configuration issues. See /hooks doctor.`;
	}

	handleInput(data: string) {
		const hook = this.hooks[this.selection.index];
		if (this.mode === "running") {
			if (data === "\x1b") this.actions.close();
			return;
		}
		if (this.mode === "file") {
			if (data === "\x1b") this.mode = "browse";
			else if (data === "\x7f" || data === "\b")
				this.file = this.file.slice(0, -1);
			else if (data === "\r" || data === "\n") {
				if (this.file.trim()) this.mode = "confirm";
			} else if (!/\p{Cc}/u.test(data)) this.file += data;
			return;
		}
		if (this.mode === "confirm") {
			if (data === "y" && hook) {
				this.mode = "running";
				void this.actions
					.test(hook, this.file)
					.then(
						message => {
							this.message = message;
						},
						error => {
							this.message = String(error);
						},
					)
					.finally(() => {
						this.mode = "browse";
						this.actions.render();
					});
			} else this.mode = "browse";
			return;
		}
		const nav = parsePopupListNav(data);
		if (nav?.type === "close") {
			this.actions.close();
			return;
		}
		if (nav?.type === "move") {
			this.selection.move(nav.delta, this.hooks.length);
			this.message = "";
			return;
		}
		if (!hook) return;
		if (data === " ") {
			if (hook.disabledReason) {
				this.message = hook.disabledReason;
				return;
			}
			try {
				this.actions.toggle(hook);
				hook.enabled = !hook.enabled;
				this.message = hook.enabled
					? "Enabled in this session"
					: "Disabled in this session";
			} catch (error) {
				this.message = String(error);
			}
		}
		if (data === "t") {
			if (!hook.enabled) {
				this.message = "Enable the handler before testing.";
				return;
			}
			this.file = "";
			this.mode = "file";
		}
	}

	render(width: number) {
		const inner = Math.max(1, width - POPUP_FRAME_OVERHEAD);
		const hook = this.hooks[this.selection.index];
		const bodyLines = renderListPopupBody(
			this.hooks,
			this.selection,
			inner,
			6,
			(item, i) =>
				renderListItem(
					{
						selected: i === this.selection.index,
						label: clean(
							`${item.enabled ? "on " : "off"} · ${item.event} · ${item.matcher ?? "*"} · ${item.source.split("/").at(-1)}`,
						),
					},
					inner,
				),
			"No handlers. Try /hooks recipes.",
		);
		if (hook) {
			const last = hook.last;
			for (const text of [
				hook.source,
				`#${hook.order} · ${hook.failurePolicy} on failure · ${hook.timeoutMs || "no"} ms deadline · ${last ? `${last.status} ${last.durationMs.toFixed(1)}ms ${last.decision ?? ""}` : "not run"}`,
				hook.disabledReason ?? hook.id,
			]) {
				bodyLines.push(renderStatusLine(clean(text), inner));
			}
		}
		const [hints, bottomText] =
			this.mode === "file"
				? ["Enter review · Esc back", `Fixture path › ${this.file}`]
				: this.mode === "confirm"
					? [
							"y run hook code (side effects possible) · other key cancels",
							`Test with ${this.file}`,
						]
					: this.mode === "running"
						? ["Esc close · test continues", "Running fixture…"]
						: ["↑↓ select · Space toggle · t test · Esc close", this.message];
		return clampPopupLines(
			renderListPopupFrame({
				popupWidth: Math.max(1, width),
				innerWidth: inner,
				title: "Hooks",
				subtitle: ` · ${this.hooks.filter(h => h.enabled).length}/${this.hooks.length} enabled`,
				bodyLines,
				hints,
				bottomText: clean(bottomText),
			}),
			width,
		);
	}
}

/**
 * Show the hook manager above the input bar for `tui`, wiring close and render
 * onto the handle so the overlay owns its own lifecycle.
 *
 * openHookManager(tui, hookDiagnostics.list(), issues, { test, toggle });
 */
export function openHookManager(
	tui: TuiHandle,
	hooks: HookDiagnostic[],
	issues: number,
	actions: Pick<Actions, "test" | "toggle">,
) {
	const manager = new HookManager(
		hooks,
		{
			...actions,
			render: () => tui.requestRender(),
			close: () => {
				active.delete(tui);
				tui.removeOverlay(manager);
			},
		},
		issues,
	);
	active.set(tui, manager);
	tui
		.showOverlay(manager, {
			anchor: "aboveInput",
			align: "left",
			maxHeight: 20,
		})
		.focus();
}

/** Route `data` to the open hook manager; false when none is open. */
export function handleHookManagerInput(tui: TuiHandle, data: string) {
	const manager = active.get(tui);
	if (!manager) return false;
	manager.handleInput(data);
	tui.requestRender();
	return true;
}
