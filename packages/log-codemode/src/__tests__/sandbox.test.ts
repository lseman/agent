import { expect, test } from "bun:test";
import { CodemodeSandbox, type CodemodeTool } from "../index.ts";

function makeSandbox(tools: CodemodeTool[]) {
	return new CodemodeSandbox({ timeoutMs: 10_000, tools });
}

test("script calls an injected tool and returns its value", async () => {
	const sandbox = makeSandbox([
		{
			name: "read_file",
			description: "Read a file.",
			execute: async (args: unknown) => {
				const { path } = args as { path: string };
				return `contents of ${path}`;
			},
		},
	]);
	try {
		const result = await sandbox.execute(`
			const contents = await tools.read_file({ path: "notes.txt" });
			text("got " + contents.length);
			return contents.toUpperCase();
		`);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toBe("CONTENTS OF NOTES.TXT");
		expect(result.output).toEqual([{ type: "text", text: "got 21" }]);
		expect(result.calls).toEqual([
			{ name: "read_file", status: "ok", durationMs: expect.any(Number) },
		]);
	} finally {
		await sandbox.close();
	}
});

test("tool errors surface to the script as Error with the same message", async () => {
	const sandbox = makeSandbox([
		{
			name: "boom",
			execute: async () => {
				throw new Error("tool exploded");
			},
		},
	]);
	try {
		const result = await sandbox.execute(`
			try {
				await tools.boom({});
				return "no error";
			} catch (error) {
				return error.message;
			}
		`);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toBe("tool exploded");
	} finally {
		await sandbox.close();
	}
});

test("scripts run in isolation: no node globals", async () => {
	const sandbox = makeSandbox([]);
	try {
		const result = await sandbox.execute(`return typeof require;`);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toBe("undefined");
	} finally {
		await sandbox.close();
	}
});

test("timeout ends the execution with a timeout error", async () => {
	const sandbox = new CodemodeSandbox({ timeoutMs: 300, tools: [] });
	try {
		const result = await sandbox.execute(`while (true) {}`);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe("timeout");
	} finally {
		await sandbox.close();
	}
});

test("store and load round-trip values across executions", async () => {
	const sandbox = makeSandbox([]);
	try {
		const first = await sandbox.execute(
			`store("seen", [1, 2, 3]); return "stored";`,
		);
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		expect(first.storeWrites.set).toEqual({ seen: [1, 2, 3] });

		const second = await sandbox.execute(`return load("seen");`, {
			store: { seen: [4, 5] },
		});
		expect(second.ok).toBe(true);
		if (!second.ok) return;
		expect(second.value).toEqual([4, 5]);
	} finally {
		await sandbox.close();
	}
});
