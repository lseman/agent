import { resolveRuntimeConfig } from "../../configuration/runtime-config.ts";
import {
	applyTrustChoice,
	resolveTrust,
	resolveTrustInfo,
	TrustStore,
} from "../../trust/index.ts";
import {
	detectImageProtocol,
	setTERMINAL,
} from "../../tui/terminal/images/image-protocol.ts";
import {
	getAvailableThemes,
	initTheme,
	theme,
} from "../../tui/terminal/theme.ts";
import { defaultProjectTrust } from "../trust.ts";
import { showTrustOverlay } from "../trust-prompt.ts";
export async function runInteractive(
	cwd: string,
	resumeSessionId?: string,
): Promise<void> {
	// Detect terminal mode
	const hasUI = Boolean(process.stdin.isTTY && process.stdout.isTTY);

	// ── Resolve trust ─────────────────────────────────────────────────────
	let loadProjectConfig = false;

	if (hasUI) {
		// ── TUI mode: show trust overlay ─────────────────────────────────
		const trustInfo = resolveTrustInfo(cwd, defaultProjectTrust());

		if (trustInfo.preDecided) {
			loadProjectConfig = trustInfo.preDecidedResult?.trusted ?? false;
		} else {
			const choice = await showTrustOverlay(cwd, trustInfo.paths);
			const store = new TrustStore();
			const result = applyTrustChoice(store, choice, cwd);
			if (!result.trusted) {
				process.exit(1);
			}
			loadProjectConfig = true;
		}
	} else {
		// ── CLI mode: resolve trust silently or with readline ────────────
		const trust = await resolveTrust({
			cwd,
			hasUI: false,
			defaultProjectTrust: defaultProjectTrust(),
		});
		loadProjectConfig = trust.trusted;
	}

	// Release the trust-only extension runtime before the real bridge starts.
	// In particular, do not leave its MCP clients or other lifecycle resources
	// alive alongside the application bridge.

	const runtimeConfig = resolveRuntimeConfig(cwd, process.env, {
		loadProjectConfig,
	});

	// Initialize theme before any component rendering
	initTheme(runtimeConfig.source.theme);
	// Initialize terminal image protocol detection for inline image support.
	const terminalInfo = detectImageProtocol();
	setTERMINAL(terminalInfo);

	// Display theme info at startup
	const themes = getAvailableThemes();
	if (themes.length > 0) {
		// eslint-disable-next-line no-console -- startup theme info
		console.error(`Theme: ${theme.name} (available: ${themes.join(", ")})`);
	}

	const { LogicianTUI } = await import("../../tui/application/tui.ts");
	const tui = new LogicianTUI(runtimeConfig);

	// Load explicit session if --session <id> was passed
	if (resumeSessionId) {
		try {
			const turns = tui.loadTurns(resumeSessionId);
			if (turns && turns.length > 0) {
				// Drop the empty session auto-created on startup — new turns
				// must accumulate onto the resumed session, not a fresh one.
				const staleSessionId = tui.currentSessionId;
				tui.restoreSession(turns);
				tui.sessionService.setCurrentSession(resumeSessionId);
				tui.currentSessionId = resumeSessionId;
				if (staleSessionId && staleSessionId !== resumeSessionId) {
					tui.sessionService.deleteSession(staleSessionId);
				}
			}
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : String(error);
			process.stderr.write(
				`error: failed to load session ${resumeSessionId}: ${message}\n`,
			);
		}
	}

	tui.start();
	let stopping = false;
	const shutdown = async (): Promise<void> => {
		if (stopping) return;
		stopping = true;
		await tui.stop();
		const recoveryTip = tui.getSessionRecoveryTip();
		if (recoveryTip) process.stderr.write(recoveryTip);
		process.exit(0);
	};
	tui.setExitHandler(() => void shutdown());
	// Bun can surface Ctrl+C as SIGINT even while stdin is in raw mode. Treat
	// that path exactly like the raw \x03 path: interrupt active work first.
	process.on("SIGINT", () => {
		if (tui.hasActiveTurn()) void tui.cancelActiveTurn();
		else void shutdown();
	});
	process.on("SIGTERM", () => void shutdown());
}
