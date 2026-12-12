import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolResult } from "../../engine/index.ts";
import type { McpClient } from "../../features/mcp/client.ts";
import {
	McpServerRegistry,
	setMcpRegistryInstance,
} from "../../features/mcp/mcp-server-registry.ts";
import {
	type ArtifactManager,
	createSessionArtifactManager,
} from "../../resources/artifact-manager.ts";
import { ConflictProtocolHandler } from "../../resources/conflict-protocol.ts";
import { IssueProtocolHandler } from "../../resources/issue-protocol.ts";
import { LocalProtocolHandler } from "../../resources/local-protocol.ts";
import { MemoryProtocolHandler } from "../../resources/memory-protocol.ts";
import { PrProtocolHandler } from "../../resources/pr-protocol.ts";
import { InternalUrlRouter } from "../../resources/router.ts";
import { createReadTool } from "../../tools/read-file.ts";
import { createWriteTool } from "../../tools/write-file.ts";
import { hasBeenRead } from "../../utilities/read-tracker.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
function temp(): string {
	const dir = mkdtempSync(path.join(tmpdir(), "protocol-fixes-"));
	dirs.push(dir);
	return dir;
}
function result(value: string | ToolResult): ToolResult {
	return typeof value === "string" ? { content: value } : value;
}
function tools() {
	const urls = new InternalUrlRouter();
	return {
		urls,
		read: createReadTool(urls),
		write: createWriteTool(urls),
	};
}

// ── memory:// ───────────────────────────────────────────────────────────────

function stubMemoryGateway() {
	return {
		listObservations: async () => [
			{ id: "obs-1", content: "hello observation" },
		],
		listMemories: async () => [{ id: "mem-1", content: "hello memory" }],
	};
}

let artifacts: ArtifactManager | undefined;

test("memory://list, memory://memories, memory://observe/<id> resolve without the host-mismatch bug", async () => {
	const { urls, read } = tools();
	urls.register(new MemoryProtocolHandler());
	const memory = stubMemoryGateway();

	const list = result(
		await read.execute({ path: "memory://list" }, { memory }),
	);
	expect(list.content).toContain("obs-1");

	const memories = result(
		await read.execute({ path: "memory://memories" }, { memory }),
	);
	expect(memories.content).toContain("mem-1");

	const observe = result(
		await read.execute({ path: "memory://observe/obs-1" }, { memory }),
	);
	expect(observe.content).toContain("hello observation");
});

test("memory:// completion offers routes, then real IDs once the gateway is configured", async () => {
	const handler = new MemoryProtocolHandler();
	const memory = stubMemoryGateway();

	const bare = await handler.complete("", { memory });
	expect(bare.map(c => c.value).sort()).toEqual(["list", "memories"]);

	const prefix = await handler.complete("mem", { memory });
	expect(prefix.map(c => c.value)).toEqual(["memories"]);

	const memories = await handler.complete("memory/", { memory });
	expect(memories.map(c => c.value)).toEqual(["memory/mem-1"]);
	expect(memories.find(c => c.value === "memory/mem-1")?.description).toBe(
		"hello memory",
	);

	const observations = await handler.complete("observe/obs-", { memory });
	expect(observations.map(c => c.value)).toEqual(["observe/obs-1"]);

	// Without a gateway only the static routes are reachable.
	const noGateway = await handler.complete("memory/", undefined);
	expect(noGateway).toEqual([]);
});

// ── pr:// / issue:// ────────────────────────────────────────────────────────

function stubGithubClient(
	calls: Array<{ name: string; args: Record<string, unknown> }>,
): McpClient {
	return {
		name: "github",
		initialize: async () => {},
		listTools: async () => [],
		callTool: async (name, args) => {
			calls.push({ name, args });
			return { pull_requests: [], issues: [] };
		},
		close: () => {},
	};
}

test("pr://owner/repo/1428/files actually invokes the GitHub client (parser no longer always returns null)", async () => {
	const registry = new McpServerRegistry();
	const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
	registry.clients = [stubGithubClient(calls)];
	setMcpRegistryInstance(registry);

	const { urls, read } = tools();
	urls.register(new PrProtocolHandler());
	const output = result(
		await read.execute({ path: "pr://octocat/Hello-World/1428/files" }, {}),
	);
	expect(calls).toHaveLength(1);
	expect(calls[0]?.name).toBe("pull_requests_get_files");
	expect(calls[0]?.args).toMatchObject({
		owner: "octocat",
		repo: "Hello-World",
		number: 1428,
	});
	expect(output.content).not.toContain("GitHub MCP server is not available");
});

test("issue://owner/repo/42/comments actually invokes the GitHub client", async () => {
	const registry = new McpServerRegistry();
	const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
	registry.clients = [stubGithubClient(calls)];
	setMcpRegistryInstance(registry);

	const { urls, read } = tools();
	urls.register(new IssueProtocolHandler());
	await read.execute({ path: "issue://octocat/Hello-World/42/comments" }, {});
	expect(calls).toHaveLength(1);
	expect(calls[0]?.name).toBe("issues_get_comments");
	expect(calls[0]?.args).toMatchObject({
		owner: "octocat",
		repo: "Hello-World",
		issue_number: 42,
	});
});

test("issue://owner/repo/abc rejects a non-numeric issue number instead of passing NaN through", async () => {
	const registry = new McpServerRegistry();
	const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
	registry.clients = [stubGithubClient(calls)];
	setMcpRegistryInstance(registry);

	const { urls, read } = tools();
	urls.register(new IssueProtocolHandler());
	const output = result(
		await read.execute({ path: "issue://octocat/Hello-World/abc" }, {}),
	);
	expect(calls).toHaveLength(0);
	expect(output.content).toContain("Use `issue://owner/repo`");
});

// ── local:// artifact selectors ───────────────────────────────────────────

test("local://<id>:5-8 and :raw work, verified against non-ASCII content (byte/line regression guard)", async () => {
	const cwd = temp();
	artifacts = undefined;
	artifacts = createSessionArtifactManager({ cwd, sessionId: "sel-test" });
	const lines = [
		"línea uno",
		"línea dos",
		"línea tres",
		"línea cuatro",
		"línea cinco",
		"línea seis",
		"línea siete",
		"línea ocho",
	];
	const id = await artifacts.save(lines.join("\n"), "tool");
	if (id === null) throw new Error("save failed");

	const { urls, read } = tools();
	urls.register(new LocalProtocolHandler(artifacts));
	const ranged = result(await read.execute({ path: `local://${id}:5-8` }, {}));
	for (const l of ["línea cinco", "línea seis", "línea siete", "línea ocho"]) {
		expect(ranged.content).toContain(l);
	}
	for (const l of ["línea uno", "línea dos", "línea tres", "línea cuatro"]) {
		expect(ranged.content).not.toContain(l);
	}

	const raw = result(await read.execute({ path: `local://${id}:raw` }, {}));
	for (const l of lines) expect(raw.content).toContain(l);

	artifacts = undefined;
});

test("large numeric artifacts reject full/raw reads but allow bounded line ranges", async () => {
	const cwd = temp();
	artifacts = undefined;
	artifacts = createSessionArtifactManager({ cwd, sessionId: "large" });
	try {
		const id = await artifacts.save(
			`first\nsecond\n${"x".repeat(8 * 1024 * 1024 + 1)}`,
			"tool",
		);
		const { urls } = tools();
		urls.register(new LocalProtocolHandler(artifacts));
		await expect(urls.resolve(`local://${id}`)).rejects.toThrow("exceeds");
		await expect(urls.resolve(`local://${id}:raw`)).rejects.toThrow("exceeds");
		expect((await urls.resolve(`local://${id}:1-2`)).content).toBe(
			"first\nsecond",
		);
		await expect(urls.resolve(`local://${id}:3`)).rejects.toThrow("exceeds");
	} finally {
		artifacts = undefined;
	}
});

test("ordinary file reads reject oversized input before recording edit snapshots", async () => {
	const cwd = temp();
	const file = path.join(cwd, "oversized.txt");
	writeFileSync(file, "x".repeat(8 * 1024 * 1024 + 1));
	const { read } = tools();
	const output = result(await read.execute({ path: file }, { cwd }));
	expect(output.isError).toBe(true);
	expect(output.content).toContain("File exceeds");
	expect(hasBeenRead(file)).toBe(false);
});

test("local://<id>:1-2,4-5 (comma-list) is not treated as a selector and falls through to full content", async () => {
	const cwd = temp();
	artifacts = undefined;
	artifacts = createSessionArtifactManager({
		cwd,
		sessionId: "sel-comma-test",
	});
	const id = await artifacts.save("alpha\nbravo\ncharlie\ndelta\necho", "tool");
	if (id === null) throw new Error("save failed");

	const { urls, read } = tools();
	urls.register(new LocalProtocolHandler(artifacts));
	const output = result(
		await read.execute({ path: `local://${id}:1-2,4-5` }, {}),
	);
	// A comma-list is not a supported selector, so nothing is dropped — a
	// true multi-range select of 1-2,4-5 would omit line 3.
	for (const line of ["alpha", "bravo", "charlie", "delta", "echo"]) {
		expect(output.content).toContain(line);
	}

	artifacts = undefined;
});

// ── conflict:// ─────────────────────────────────────────────────────────────

function conflictFixture(): string {
	return [
		"before",
		"<<<<<<< ours-1",
		"mine-1",
		"=======",
		"theirs-1",
		">>>>>>> theirs-1",
		"middle",
		"<<<<<<< ours-2",
		"mine-2",
		"=======",
		"theirs-2",
		">>>>>>> theirs-2",
		"after",
	].join("\n");
}

test("conflict://<file> lists blocks and conflict://<file>:<index> reads one", async () => {
	const cwd = temp();
	writeFileSync(path.join(cwd, "app.ts"), conflictFixture());
	const { urls, read } = tools();
	urls.register(new ConflictProtocolHandler());

	const listing = result(
		await read.execute({ path: "conflict://app.ts" }, { cwd }),
	);
	expect(listing.content).toContain("Block 0");
	expect(listing.content).toContain("Block 1");

	const block0 = result(
		await read.execute({ path: "conflict://app.ts:0" }, { cwd }),
	);
	expect(block0.content).toContain("mine-1");
	expect(block0.content).toContain("theirs-1");
});

test("conflict:// write resolves only the targeted block, leaving the other's markers intact", async () => {
	const cwd = temp();
	const file = path.join(cwd, "app.ts");
	writeFileSync(file, conflictFixture());
	const { urls, read, write } = tools();
	urls.register(new ConflictProtocolHandler());

	await read.execute({ path: "app.ts" }, { cwd }); // read-before-write gate
	const output = result(
		await write.execute(
			{ path: "conflict://app.ts:0", content: "ours" },
			{ cwd },
		),
	);
	expect(output.isError).not.toBe(true);

	const after = result(await read.execute({ path: "app.ts" }, { cwd }));
	expect(after.content).toContain("mine-1");
	expect(after.content).not.toContain("<<<<<<< ours-1");
	// second block untouched
	expect(after.content).toContain("<<<<<<< ours-2");
	expect(after.content).toContain("mine-2");
	expect(after.content).toContain("theirs-2");
});

test("conflict:// write with a bare file path (no index) resolves every block", async () => {
	const cwd = temp();
	const file = path.join(cwd, "app.ts");
	writeFileSync(file, conflictFixture());
	const { urls, read, write } = tools();
	urls.register(new ConflictProtocolHandler());

	await read.execute({ path: "app.ts" }, { cwd });
	await write.execute(
		{ path: "conflict://app.ts", content: "theirs" },
		{ cwd },
	);

	const after = result(await read.execute({ path: "app.ts" }, { cwd }));
	expect(after.content).toContain("theirs-1");
	expect(after.content).toContain("theirs-2");
	expect(after.content).not.toContain("<<<<<<<");
});

test("conflict:// write rejects an invalid strategy", async () => {
	const cwd = temp();
	writeFileSync(path.join(cwd, "app.ts"), conflictFixture());
	const { urls, read, write } = tools();
	urls.register(new ConflictProtocolHandler());
	await read.execute({ path: "app.ts" }, { cwd });

	const output = result(
		await write.execute(
			{ path: "conflict://app.ts:0", content: "bogus" },
			{ cwd },
		),
	);
	expect(output.content).toContain("Error");
});

test("conflict:// write to a file that hasn't been read is rejected", async () => {
	const cwd = temp();
	writeFileSync(path.join(cwd, "app.ts"), conflictFixture());
	const { urls, write } = tools();
	urls.register(new ConflictProtocolHandler());

	const output = result(
		await write.execute(
			{ path: "conflict://app.ts:0", content: "ours" },
			{ cwd },
		),
	);
	expect(output.content).toContain("Error");
});

test("conflict:// rejects path traversal (no containment check previously)", async () => {
	const cwd = temp();
	const outside = temp();
	writeFileSync(path.join(outside, "secret.ts"), conflictFixture());
	const { urls, read } = tools();
	urls.register(new ConflictProtocolHandler());

	const output = result(
		await read.execute(
			{ path: `conflict://../${path.basename(outside)}/secret.ts` },
			{ cwd },
		),
	);
	expect(output.isError).toBe(true);
});

// ── :conflicts selector on a plain file read ────────────────────────────────

test("path:conflicts formats the file's conflict blocks (previously advertised but never wired up)", async () => {
	const cwd = temp();
	writeFileSync(path.join(cwd, "app.ts"), conflictFixture());
	const { read } = tools();
	const output = result(
		await read.execute({ path: "app.ts:conflicts" }, { cwd }),
	);
	expect(output.content).toContain("Conflict #0");
	expect(output.content).toContain("Conflict #1");
	expect(output.content).toContain("mine-1");
});

test("hasBeenRead(file) reflects reads through both the plain path and conflict:// after a write", async () => {
	const cwd = temp();
	const file = path.join(cwd, "app.ts");
	writeFileSync(file, conflictFixture());
	const { urls, read, write } = tools();
	urls.register(new ConflictProtocolHandler());

	expect(hasBeenRead(file)).toBe(false);
	await read.execute({ path: "app.ts" }, { cwd });
	expect(hasBeenRead(file)).toBe(true);
	await write.execute(
		{ path: "conflict://app.ts:0", content: "ours" },
		{ cwd },
	);
	// A second write right after the first should not be blocked by staleness
	// (refreshAfterWrite must run after a successful conflict:// write).
	// Indices are recomputed by re-scanning the file each time, so the block
	// that was "index 1" before the first resolution is "index 0" now.
	const second = result(
		await write.execute(
			{ path: "conflict://app.ts:0", content: "theirs" },
			{ cwd },
		),
	);
	expect(second.isError).not.toBe(true);
});
