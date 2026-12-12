import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { InternalUrlRouter } from "../../resources/router.ts";
import { createGrepTool } from "../../tools/search.ts";

function fixture() {
	const cwd = mkdtempSync(join(tmpdir(), "logician-mixed-grep-"));
	writeFileSync(join(cwd, "notes.txt"), "needle file one\nneedle file two\n");
	writeFileSync(join(cwd, "other.txt"), "needle other\n");
	mkdirSync(join(cwd, "directory"));
	writeFileSync(join(cwd, "directory", "child.txt"), "needle child\n");
	const router = new InternalUrlRouter();
	router.register({
		scheme: "fixture",
		immutable: true,
		resolve: async (url, context) => {
			const sourcePath =
				url.host === "backed"
					? join(cwd, "notes.txt")
					: url.host === "directory"
						? join(cwd, "directory")
						: undefined;
			return {
				url: url.href,
				content: context?.pathOnly ? "" : `before\nneedle ${url.host}\nafter\n`,
				...(sourcePath ? { sourcePath } : {}),
			};
		},
	});
	return {
		cwd,
		tool: createGrepTool(router),
		close: () => rmSync(cwd, { recursive: true, force: true }),
	};
}

for (const paths of [
	"notes.txt;fixture://virtual",
	"fixture://virtual;notes.txt",
]) {
	test(`search includes both sources and preserves labels: ${paths}`, async () => {
		const f = fixture();
		try {
			const result = await f.tool.execute(
				{ pattern: "needle", path: paths },
				{ cwd: f.cwd },
			);
			const text = typeof result === "string" ? result : result.content;
			expect(text).toContain("notes.txt:1: needle file one");
			expect(text).toContain("notes.txt:2: needle file two");
			expect(text).toContain("fixture://virtual:2: needle virtual");
			expect(text.split("\n").filter(line => /:\d+: /.test(line))).toHaveLength(
				3,
			);
		} finally {
			f.close();
		}
	});
}

test("one skip and limit span filesystem, backed and virtual resources", async () => {
	const f = fixture();
	try {
		const result = await f.tool.execute(
			{
				pattern: "needle",
				path: "notes.txt;fixture://backed;fixture://virtual",
				skip: 3,
				limit: 2,
				context: 1,
			},
			{ cwd: f.cwd },
		);
		const text = typeof result === "string" ? result : result.content;
		expect(text).toContain("fixture://backed:2: needle file two");
		expect(text).toContain("fixture://virtual:2: needle virtual");
		expect(text).toContain("fixture://virtual-1- before");
		expect(text).toContain("fixture://virtual-3- after");
		expect(text).not.toContain("notes.txt:");
	} finally {
		f.close();
	}
});

test("skip beyond an in-memory source continues at the correct filesystem row", async () => {
	const f = fixture();
	try {
		const result = await f.tool.execute(
			{
				pattern: "needle",
				path: "fixture://virtual;notes.txt",
				skip: 2,
				limit: 1,
			},
			{ cwd: f.cwd },
		);
		const text = typeof result === "string" ? result : result.content;
		expect(text).toContain("notes.txt:2: needle file two");
		expect(text).not.toContain("fixture://virtual:");
	} finally {
		f.close();
	}
});

test("each backed resource and local file retains its own label", async () => {
	const f = fixture();
	try {
		const result = await f.tool.execute(
			{
				pattern: "needle",
				path: "fixture://backed;other.txt;fixture://directory",
			},
			{ cwd: f.cwd },
		);
		const text = typeof result === "string" ? result : result.content;
		expect(text).toContain("fixture://backed:1: needle file one");
		expect(text).toContain("other.txt:1: needle other");
		expect(text).toContain("fixture://directory/child.txt:1: needle child");
	} finally {
		f.close();
	}
});

test("repeated file selectors keep independent ranges before global pagination", async () => {
	const f = fixture();
	try {
		const result = await f.tool.execute(
			{
				pattern: "needle",
				path: "notes.txt:1-1;notes.txt:2-2;fixture://virtual",
				skip: 1,
				limit: 2,
			},
			{ cwd: f.cwd },
		);
		const text = typeof result === "string" ? result : result.content;
		expect(text).toContain("notes.txt:2: needle file two");
		expect(text).not.toContain("notes.txt:1:");
		expect(text).toContain("fixture://virtual:2: needle virtual");
	} finally {
		f.close();
	}
});

test("invalid later targets fail the request instead of returning partial matches", async () => {
	const f = fixture();
	try {
		const result = await f.tool.execute(
			{ pattern: "needle", path: "fixture://virtual;missing.txt" },
			{ cwd: f.cwd },
		);
		expect(typeof result).toBe("object");
		if (typeof result !== "string") {
			expect(result.isError).toBe(true);
			expect(result.content).toContain("Path not found");
			expect(result.content).not.toContain("needle virtual");
		}
	} finally {
		f.close();
	}
});

test("default search directory resolves relative to a relative session cwd once", async () => {
	const f = fixture();
	try {
		const result = await f.tool.execute(
			{ pattern: "needle" },
			{ cwd: relative(process.cwd(), f.cwd) },
		);
		const text = typeof result === "string" ? result : result.content;
		expect(text).toContain("notes.txt:1: needle file one");
	} finally {
		f.close();
	}
});

test("mixed resources share the final output byte cap and truncation metadata", async () => {
	const router = new InternalUrlRouter();
	router.register({
		scheme: "fixture",
		immutable: true,
		resolve: async url => ({
			url: url.href,
			content: `needle ${"x".repeat(200)}\n`.repeat(300),
		}),
	});
	const result = await createGrepTool(router).execute(
		{
			pattern: "needle",
			path: "fixture://first;fixture://second",
			limit: 1000,
		},
		{},
	);
	expect(typeof result).toBe("object");
	if (typeof result !== "string") {
		expect(result.details?.truncation).toMatchObject({ truncated: true });
		expect(Buffer.byteLength(result.content)).toBeLessThan(52 * 1024);
	}
});
