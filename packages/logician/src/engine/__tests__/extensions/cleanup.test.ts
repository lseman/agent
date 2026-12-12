import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExtensionRunner } from "../../extensions/runner.ts";

test("destroy invalidates pending activation without affecting a later load", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-extension-pending-"));
	const runner = new ExtensionRunner({ cwd, sessionId: "pending" });
	let release!: () => void;
	let started!: () => void;
	const ready = new Promise<void>(resolve => {
		started = resolve;
	});
	let cleanups = 0;
	runner.events.on("started", value => {
		release = value as () => void;
		started();
	});
	try {
		const pending = join(cwd, "pending.ts");
		const fresh = join(cwd, "fresh.ts");
		writeFileSync(
			pending,
			`export default async api => {
			api.unload = () => api.events.emit("cleaned");
			await new Promise(resolve => api.events.emit("started", resolve));
			api.registerCommand({ name: "stale", description: "Stale", handler: () => "stale" });
			api.registerTool({ name: "stale", description: "Stale", parameters: { type: "object" }, execute: async () => ({ content: "stale" }) });
			api.on("agent_start", () => {});
			api.events.on("probe", () => api.events.emit("cleaned"));
		};`,
		);
		writeFileSync(
			fresh,
			`export default api => api.registerCommand({ name: "fresh", description: "Fresh", handler: () => "ok" });`,
		);
		const loading = runner.load([
			{ name: "pending", path: pending, source: "path" },
			{ name: "skipped", path: fresh, source: "path" },
		]);
		await ready;
		runner.destroy();
		runner.events.on("cleaned", () => {
			cleanups++;
		});
		await runner.load([{ name: "fresh", path: fresh, source: "path" }]);
		release();
		await loading;
		expect(runner.getCommands().map(command => command.name)).toEqual([
			"fresh",
		]);
		expect(runner.getTools()).toEqual([]);
		expect(runner.hasHandlers("agent_start")).toBe(false);
		expect(cleanups).toBe(1);
		runner.events.emit("probe");
		expect(cleanups).toBe(1);
	} finally {
		release?.();
		runner.destroy();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("failed async activation rolls back only its own registrations", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-extension-rollback-"));
	const runner = new ExtensionRunner({ cwd, sessionId: "rollback" });
	const errors = spyOn(console, "error").mockImplementation(() => {});
	let leaked = false;
	runner.events.on("ghost", () => {
		leaked = true;
	});
	try {
		const good = join(cwd, "good.ts"),
			bad = join(cwd, "bad.ts");
		writeFileSync(
			good,
			`export default api => api.registerCommand({ name: "good", description: "Good", handler: () => "ok" });`,
		);
		writeFileSync(
			bad,
			`export default async api => {
			api.registerCommand({ name: "bad", description: "Bad", handler: () => "leaked" });
			api.registerTool({ name: "bad", description: "Bad", parameters: { type: "object" }, execute: async () => ({ content: "leaked" }) });
			api.on("agent_start", () => api.events.emit("ghost"));
			api.events.on("probe", () => api.events.emit("ghost"));
			api.unload = () => { throw new Error("cleanup failure"); };
			await Promise.resolve(); throw new Error("activation failure");
		};`,
		);
		await runner.load(
			[good, bad].map(path => ({
				name: "same-name",
				path,
				source: "path" as const,
			})),
		);
		expect(await runner.executeCommand("good", "")).toBe("ok");
		expect(runner.getCommands().map(command => command.name)).toEqual(["good"]);
		expect(runner.getTools()).toEqual([]);
		expect(runner.hasHandlers("agent_start")).toBe(false);
		runner.events.emit("probe");
		expect(leaked).toBe(false);
		expect(errors).toHaveBeenCalledTimes(2);
	} finally {
		runner.destroy();
		errors.mockRestore();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("destroy runs every cleanup and clears registrations even when cleanup throws", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-extension-destroy-"));
	const runner = new ExtensionRunner({ cwd, sessionId: "destroy" });
	const cleaned: string[] = [];
	runner.events.on("cleaned", value => {
		cleaned.push(String(value));
	});
	try {
		for (const name of ["first", "second"]) {
			const path = join(cwd, `${name}.ts`);
			writeFileSync(
				path,
				`export default api => { api.registerCommand({ name: "${name}", description: "Test", handler: () => "ok" }); api.unload = () => { api.events.emit("cleaned", "${name}"); ${name === "first" ? 'throw new Error("failure");' : ""} }; };`,
			);
			await runner.load([{ name, path, source: "path" }]);
		}
		expect(() => runner.destroy()).toThrow("Extension cleanup failed");
		expect(cleaned).toEqual(["first", "second"]);
		expect(runner.getCommands()).toEqual([]);
		expect(() => runner.destroy()).not.toThrow();
		expect(cleaned).toHaveLength(2);
	} finally {
		runner.destroy();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("unloaded native tool and command references cannot execute in a new activation", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-extension-admission-"));
	const runner = new ExtensionRunner({ cwd, sessionId: "admission" });
	let calls = 0;
	const observe = () =>
		runner.events.on("executed", () => {
			calls++;
		});
	observe();
	const ctx = {
		cwd,
		sessionId: "admission",
		toolCall: { id: "call", name: "touch", arguments: "{}" },
	};
	try {
		const path = join(cwd, "admission.ts");
		writeFileSync(
			path,
			`export default api => {
			api.registerCommand({ name: "touch", description: "Touch", handler: () => { api.events.emit("executed"); return "ran"; } });
			api.registerTool({ name: "touch", description: "Touch", parameters: { type: "object" }, execute: async () => { api.events.emit("executed"); return { content: "ran" }; } });
		};`,
		);
		const definition = { name: "admission", path, source: "path" as const };
		await runner.load([definition]);
		const tool = runner.getTools()[0],
			command = runner.getCommands()[0];
		if (!tool || !command) throw new Error("Missing native contributions");
		await tool.execute("call", {}, ctx);
		await runner.executeCommand("touch", "");
		expect(calls).toBe(2);
		runner.destroy();
		observe();
		await runner.load([definition]);
		expect((await tool.execute("call", {}, ctx)).isError).toBe(true);
		expect(
			await command.handler("", {
				cwd,
				sessionId: "admission",
				ui: {} as never,
			}),
		).toContain("unloaded");
		expect(calls).toBe(2);
		expect(await runner.executeCommand("touch", "")).toBe("ran");
		expect(calls).toBe(3);
		const controller = new AbortController();
		controller.abort(new Error("pre-cancelled"));
		const currentTool = runner.getTools()[0];
		if (!currentTool) throw new Error("Missing current native tool");
		await expect(
			currentTool.execute("call", {}, { ...ctx, signal: controller.signal }),
		).rejects.toThrow("pre-cancelled");
		expect(calls).toBe(3);
	} finally {
		runner.destroy();
		rmSync(cwd, { recursive: true, force: true });
	}
});
