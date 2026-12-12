import type { RuntimeEvent } from "../../engine/contracts/events.ts";
import type { Tool } from "../../engine/index.ts";
import {
	createSandboxTool,
	detectBwrap,
	type SandboxProfile,
} from "../../tools/sandbox.ts";

export interface SandboxCommandDependencies {
	cwd: string;
	getProfile: () => SandboxProfile;
	setProfile: (profile: SandboxProfile) => void;
	emit: (event: RuntimeEvent) => void;
	tool?: Tool;
	detect?: typeof detectBwrap;
}

/** Direct user commands share the device's policy, without a model round trip. */
export class SandboxCommand {
	private readonly runs = new Map<AbortController, Promise<void>>();
	private closed = false;
	constructor(private readonly deps: SandboxCommandDependencies) {}
	isActive(): boolean {
		return this.runs.size > 0;
	}
	closeAdmission(): void {
		this.closed = true;
	}
	async cancel(): Promise<void> {
		const runs = [...this.runs];
		for (const [controller] of runs) controller.abort();
		await Promise.allSettled(runs.map(([, work]) => work));
	}
	async command(raw: string): Promise<void> {
		if (this.closed)
			throw new Error("Runtime has stopped accepting sandbox commands");
		const args = raw.replace(/^\/sandbox(?:\s+|$)/i, "").trim();
		if (!args || args === "status") {
			return this.track(async signal => {
				const status = await (this.deps.detect ?? detectBwrap)(
					undefined,
					signal,
					true,
				);
				signal.throwIfAborted();
				if (this.closed) return;
				this.notice(
					"Sandbox",
					`Profile: ${this.deps.getProfile()}. Bubblewrap: ${status.available ? status.path : "unavailable"}.\nApplies to /sandbox and the sandbox tool. Ordinary tools use their own execution policies.\nProfiles: none (host execution), code (read-only host, writable temporary files, no network), full (code plus namespaces).\nUse /sandbox profile <none|code|full> or /sandbox run <command>.`,
				);
			});
		}
		if (/^profile(?:\s|$)/i.test(args)) {
			const profile = args.replace(/^profile\s*/i, "").toLowerCase();
			if (!["none", "code", "full"].includes(profile))
				throw new Error("Usage: /sandbox profile <none|code|full>");
			this.deps.setProfile(profile as SandboxProfile);
			return;
		}
		const command = args.replace(/^run\s+/i, "");
		const profile = this.deps.getProfile();
		const tool = this.deps.tool ?? createSandboxTool(() => profile);
		return this.track(async signal => {
			const result = await tool.execute(
				{ command },
				{ cwd: this.deps.cwd, signal },
			);
			signal.throwIfAborted();
			this.notice(
				`Sandbox (${profile})`,
				typeof result === "string" ? result : result.content,
				typeof result !== "string" && result.isError ? "error" : "info",
			);
		});
	}
	private async track(
		run: (signal: AbortSignal) => Promise<void>,
	): Promise<void> {
		const controller = new AbortController();
		const work = Promise.resolve().then(() => {
			controller.signal.throwIfAborted();
			return run(controller.signal);
		});
		this.runs.set(controller, work);
		try {
			await work;
		} catch (error) {
			if (!controller.signal.aborted) throw error;
		} finally {
			this.runs.delete(controller);
		}
	}
	private notice(
		label: string,
		text: string,
		level: "info" | "error" = "info",
	): void {
		this.deps.emit({ type: "notice", label, text, level });
	}
}
