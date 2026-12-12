import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry } from "../../engine/index.ts";
import { InternalUrlRouter } from "../../resources/router.ts";
import { createGrepTool, grep } from "../../tools/search.ts";

function content(result: Awaited<ReturnType<typeof grep.execute>>): string {
	return typeof result === "string" ? result : result.content;
}

function virtualGrep(text: string) {
	const router = new InternalUrlRouter();
	router.register({
		scheme: "fixture",
		immutable: true,
		resolve: async url => ({ url: url.href, content: text }),
	});
	return createGrepTool(router);
}

test("prepared grep calls preserve ignoreCase", async () => {
	const tool = virtualGrep("ALPHA\n");
	const registry = new ToolRegistry({ cache: null });
	registry.register(tool);
	const result = await registry.execute({
		id: "case",
		name: "grep",
		arguments: JSON.stringify({
			pattern: "alpha",
			path: "fixture://text",
			ignoreCase: true,
		}),
	});
	expect(result.content).toContain("ALPHA");
});

test("virtual resources honor case precedence, skip and context together", async () => {
	const tool = virtualGrep("before\nAlpha\nbetween\nALPHA\nafter\n");
	const result = await tool.execute(
		{
			pattern: "alpha",
			path: "fixture://text",
			case: false,
			skip: 1,
			limit: 1,
			context: 1,
		},
		{},
	);
	const text = content(result);
	expect(text).toContain(":4: ALPHA");
	expect(text).toContain("-3- between");
	expect(text).toContain("-5- after");
	expect(text).not.toContain(":2: Alpha");
	const sensitive = await tool.execute(
		{ pattern: "alpha", path: "fixture://text", case: true, ignoreCase: true },
		{},
	);
	expect(content(sensitive)).toBe("No matches found.");
});

test("line ranges are applied before pagination and the match limit", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-grep-range-"));
	try {
		writeFileSync(
			join(cwd, "notes.txt"),
			Array.from({ length: 130 }, (_, index) => `needle ${index + 1}`).join(
				"\n",
			),
		);
		const result = await grep.execute(
			{ pattern: "needle", path: "notes.txt:120-125", skip: 1, limit: 2 },
			{ cwd },
		);
		const text = content(result);
		expect(text).toContain(":121: needle 121");
		expect(text).toContain(":122: needle 122");
		expect(text).not.toContain(":120: needle 120");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("multi-path context completes the selected page and ignores buffered extra matches", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-grep-context-"));
	try {
		writeFileSync(
			join(cwd, "a.txt"),
			"before\nneedle one\nbetween\nneedle two\nafter\n" +
				"needle extra\n".repeat(10000),
		);
		writeFileSync(join(cwd, "b.txt"), "no matches\n");
		const result = await grep.execute(
			{ pattern: "needle", path: "a.txt;b.txt", skip: 1, limit: 1, context: 1 },
			{ cwd },
		);
		const text = content(result);
		expect(text).toContain(":4: needle two");
		expect(text).toContain("-3- between");
		expect(text).toContain("-5- after");
		expect(text.split("\n").filter(line => /:\d+: /.test(line))).toHaveLength(
			1,
		);
		const noContext = content(
			await grep.execute(
				{ pattern: "needle", path: "a.txt;b.txt", limit: 1 },
				{ cwd },
			),
		);
		expect(
			noContext.split("\n").filter(line => /:\d+: /.test(line)),
		).toHaveLength(1);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("single-file pagination preserves the first selected match's context", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-grep-page-"));
	try {
		writeFileSync(
			join(cwd, "notes.txt"),
			"before\nneedle one\nbetween\nneedle two\nafter\n",
		);
		const text = content(
			await grep.execute(
				{ pattern: "needle", path: "notes.txt", skip: 1, limit: 1, context: 2 },
				{ cwd },
			),
		);
		expect(text).toContain("-3- between");
		expect(text).toContain(":4: needle two");
		expect(text).toContain("-5- after");
		expect(text).not.toContain("-6-");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("files and directories find matches beyond the native oversized-file prefix", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-grep-large-"));
	try {
		const padding = `padding ${"x".repeat(120)}\n`.repeat(40000);
		writeFileSync(join(cwd, "large.txt"), `${padding}needle at the end\n`);
		for (const path of ["large.txt", "."]) {
			const text = content(
				await grep.execute({ pattern: "needle", path }, { cwd }),
			);
			expect(text).toContain(":40001: needle at the end");
		}
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("invalid grep arguments and cancelled searches do not resolve resources", async () => {
	let resolutions = 0;
	const router = new InternalUrlRouter();
	router.register({
		scheme: "counted",
		immutable: false,
		resolve: async url => {
			resolutions++;
			return { url: url.href, content: "needle" };
		},
	});
	const tool = createGrepTool(router);
	for (const invalid of [
		{ limit: 0 },
		{ limit: 1001 },
		{ skip: -1 },
		{ skip: 0.5 },
		{ context: 21 },
		{ ignoreCase: "yes" },
	]) {
		const result = await tool.execute(
			{ pattern: "needle", path: "counted://fixture", ...invalid },
			{},
		);
		expect(result).toMatchObject({ isError: true });
	}
	const cancelled = await tool.execute(
		{ pattern: "needle", path: "counted://fixture" },
		{ signal: AbortSignal.abort() },
	);
	expect(cancelled).toMatchObject({ isError: true });
	expect(resolutions).toBe(0);
});

test("oversized rg lines and submatches retain bounded previews and following context", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "logician-grep-json-large-"));
	try {
		writeFileSync(
			join(cwd, "large.txt"),
			`needle ${"x".repeat(12 * 1024 * 1024)}\ntail\n`,
		);
		const result = await grep.execute(
			{ pattern: ".+", path: "large.txt", limit: 1, context: 1 },
			{ cwd },
		);
		expect(result).toMatchObject({
			details: { linesTruncated: true, matchLimitReached: 1 },
		});
		const text = content(result);
		expect(text).toContain("large.txt:1: needle");
		expect(text).toContain("large.txt-2- tail");
		expect(Buffer.byteLength(text)).toBeLessThan(2000);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

const unixTest = process.platform === "win32" ? test.skip : test;
unixTest(
	"malformed rg output produces a failed tool result instead of a no-match success",
	async () => {
		const cwd = mkdtempSync(join(tmpdir(), "logician-grep-invalid-json-"));
		let worker: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
		let deadline: ReturnType<typeof setTimeout> | undefined;
		try {
			writeFileSync(join(cwd, "a.txt"), "x\n");
			writeFileSync(join(cwd, "b.txt"), "x\n");
			writeFileSync(
				join(cwd, "rg"),
				`#!${process.execPath}\nprocess.stdout.write('{"type":}\\n'); setTimeout(() => process.exit(0), 1000);\n`,
				{ mode: 0o755 },
			);
			const entry = join(import.meta.dir, "../../tools/search.ts");
			const source = `const { grep } = await import(${JSON.stringify(entry)}); console.log(JSON.stringify(await grep.execute({pattern:"x",path:"a.txt;b.txt"},{cwd:process.cwd()})));`;
			worker = Bun.spawn([process.execPath, "--eval", source], {
				cwd,
				stdin: "ignore",
				env: { ...process.env, PATH: `${cwd}:${process.env.PATH ?? ""}` },
				stdout: "pipe",
				stderr: "pipe",
			});
			deadline = setTimeout(() => worker?.kill("SIGKILL"), 3000);
			const [exit, stdout, stderr] = await Promise.all([
				worker.exited,
				new Response(worker.stdout).text(),
				new Response(worker.stderr).text(),
			]);
			expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
			expect(JSON.parse(stdout)).toMatchObject({ isError: true });
			expect(JSON.parse(stdout).content).toContain(
				"Unable to decode ripgrep output",
			);
		} finally {
			clearTimeout(deadline);
			worker?.kill();
			rmSync(cwd, { recursive: true, force: true });
		}
	},
);
