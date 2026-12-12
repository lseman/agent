import { expect, spyOn, test } from "bun:test";
import { RuntimeEventBus } from "../../application/index.ts";
import * as gitStatus from "../application/diagnostics/git-status.ts";
import {
	type BridgeEventHandlerCtx,
	setupBridge,
} from "../application/events.ts";
import { INITIAL_TURN_STATE } from "../state/turn-state.ts";
import { initTheme } from "../terminal/theme.ts";

test("disposing bridge setup suppresses subscriptions and late initialization", async () => {
	const events = new RuntimeEventBus();
	let resolveInitialization: (state: Record<string, unknown>) => void =
		() => {};
	const initialization = new Promise<Record<string, unknown>>(resolve => {
		resolveInitialization = resolve;
	});
	const statusUpdates: unknown[] = [];
	const systemMessages: string[] = [];
	const ctx = {
		bridge: {
			events,
			init: () => initialization,
			getSandboxMode: () => "workspace-write",
			getSettingsData: () => ({ memoriamEnabled: false }),
		},
		statusPanel: { update: (value: unknown) => statusUpdates.push(value) },
		transcript: {
			addSystemMessage: (message: string) => systemMessages.push(message),
			getTurns: () => [],
		},
		transcriptDisplay: { setTurns: () => {} },
		tui: { requestRender: () => {} },
	} as unknown as BridgeEventHandlerCtx;

	const dispose = setupBridge(ctx);
	dispose();
	events.notifyError(new Error("after disposal"));
	resolveInitialization({ context_tokens: 12, context_max_tokens: 100 });
	await initialization;
	await Promise.resolve();

	expect(statusUpdates).toEqual([]);
	expect(systemMessages).toEqual([]);
});

for (const outcome of ["turn-started", "disposed", "empty"] as const) {
	test(`startup Git completion respects current transcript lifetime (${outcome})`, async () => {
		initTheme();
		const pending = Promise.withResolvers<string>();
		const entered = Promise.withResolvers<void>();
		let signal: AbortSignal | undefined;
		const version = spyOn(gitStatus, "getGitVersion").mockImplementation(
			(_cwd, inputSignal) => {
				signal = inputSignal;
				entered.resolve();
				return pending.promise;
			},
		);
		const banners: string[] = [];
		let turns: unknown[] = [];
		const ctx = {
			bridge: {
				events: new RuntimeEventBus(),
				init: async () => ({}),
				getSandboxMode: () => "code",
				getSettingsData: () => ({ memoriamEnabled: false }),
				getExtensionCommands: () => [],
				getPrompts: () => [],
			},
			slashPopup: { getCommands: () => [], setCommands: () => {} },
			statusPanel: { update: () => {} },
			transcript: {
				getTurns: () => turns,
				addBannerMessage: (message: string) => banners.push(message),
				addSystemMessage: () => {},
			},
			transcriptDisplay: { setTurns: () => {}, setEmptyStateContext: () => {} },
			tui: { requestRender: () => {} },
		} as unknown as BridgeEventHandlerCtx;
		const dispose = setupBridge(ctx);
		try {
			await entered.promise;
			if (outcome === "turn-started")
				turns = [{ role: "user", content: "work" }];
			if (outcome === "disposed") dispose();
			pending.resolve("main@12345678");
			await new Promise(resolve => setImmediate(resolve));
			expect(banners).toHaveLength(outcome === "empty" ? 1 : 0);
			if (outcome === "disposed") expect(signal?.aborted).toBe(true);
		} finally {
			dispose();
			version.mockRestore();
		}
	});
}

for (const outcome of ["success", "disposed", "failure"] as const) {
	test(`MCP status refresh owns asynchronous publication (${outcome})`, async () => {
		const events = new RuntimeEventBus();
		const pending = Promise.withResolvers<Record<string, unknown>>();
		const updates: Array<Record<string, unknown>> = [];
		const ctx = {
			bridge: {
				events,
				init: () => new Promise(() => {}),
				getState: () => pending.promise,
			},
			turnState: INITIAL_TURN_STATE,
			workSurface: { setPhase: () => {} },
			statusPanel: {
				update: (value: Record<string, unknown>) => updates.push(value),
				startAnimation: () => {},
				stopAnimation: () => {},
			},
			transcript: { handleEvent: () => {} },
			transcriptDisplay: {
				startAnimation: () => {},
				stopAnimation: () => {},
				setEmptyStateContext: () => {},
			},
			tui: { requestRender: () => {} },
		} as unknown as BridgeEventHandlerCtx;
		const dispose = setupBridge(ctx);
		try {
			events.emit({
				type: "notice",
				label: "MCP",
				text: "loaded",
				level: "info",
			});
			if (outcome === "disposed") dispose();
			if (outcome === "failure")
				pending.reject(new Error("status unavailable"));
			else pending.resolve({ mcp_servers: 3 });
			await new Promise(resolve => setImmediate(resolve));
			const projected = updates.filter(update => "mcpServerCount" in update);
			expect(projected).toEqual(
				outcome === "success" ? [{ mcpServerCount: 3, mcpLoading: false }] : [],
			);
		} finally {
			dispose();
		}
	});
}
