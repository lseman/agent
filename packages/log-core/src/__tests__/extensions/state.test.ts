import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExtensionRunner } from "../../extensions/runner.ts";

test("extension state preserves JSON value types and ordinary prototype key names across reloads", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-extension-state-"));
	const previous = process.env.XDG_DATA_HOME;
	process.env.XDG_DATA_HOME = cwd;
	const runner = new ExtensionRunner({ cwd, sessionId: "state" });
	try {
		const path = join(cwd, "extension.ts");
		writeFileSync(
			path,
			`export default api => api.on("agent_start", async (event, ctx) => {
			const { operation, key, value } = event.context;
			if (operation === "set") return ctx.state.set(key, value);
			if (operation === "delete") return ctx.state.delete(key);
			if (operation === "keys") return ctx.state.keys();
			return ctx.state.get(key);
		});`,
		);
		const definition = { name: "state", path, source: "path" as const };
		const call = (operation: string, key = "", value?: unknown) =>
			runner.emit({
				type: "agent_start",
				context: { cwd, sessionId: "state", operation, key, value },
			});
		await runner.load([definition]);
		expect(await call("get", "toString")).toBeUndefined();
		const entries: Array<[string, unknown]> = [
			["boolean-string", "true"],
			["number-string", "123"],
			["null-string", "null"],
			["object-string", '{"x":1}'],
			["quoted-string", '"hello"'],
			["empty", ""],
			["boolean", true],
			["number", 123],
			["null", null],
			["object", { x: [1, "two"] }],
			["__proto__", "saved"],
			["constructor", "custom"],
		];
		for (const [key, value] of entries) await call("set", key, value);
		runner.destroy();
		await runner.load([definition]);
		for (const [key, value] of entries)
			expect(await call("get", key)).toEqual(value);
		expect(await call("keys")).toEqual(entries.map(([key]) => key).sort());
		await call("delete", "__proto__");
		expect(await call("get", "__proto__")).toBeUndefined();
	} finally {
		runner.destroy();
		if (previous === undefined) delete process.env.XDG_DATA_HOME;
		else process.env.XDG_DATA_HOME = previous;
		rmSync(cwd, { recursive: true, force: true });
	}
});
