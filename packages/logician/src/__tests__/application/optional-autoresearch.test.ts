import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	RegisteredCommand,
	RegisteredTool,
} from "../../engine/index.ts";
import { createAutoresearchExtension } from "../../features/autoresearch/extension.ts";
import { AutoresearchSession } from "../../features/autoresearch/session.ts";
import { createSlashCommands } from "../../features/commands/slash-commands.ts";

test("experiment cancellation also stops the checks subprocess", async () => {
	const directory = mkdtempSync(
		join(tmpdir(), "logician-research-checks-cancel-"),
	);
	const marker = join(directory, "checks-started");
	const session = new AutoresearchSession(directory);
	const controller = new AbortController();
	try {
		mkdirSync(join(directory, ".auto"));
		writeFileSync(
			join(directory, ".auto/checks.sh"),
			"echo $$ > checks-started\nsleep 30\n",
		);
		const pending = session.runExperiment(
			{ command: "echo benchmark-passed" },
			controller.signal,
		);
		const deadline = Date.now() + 2000;
		while (!existsSync(marker) && Date.now() < deadline) await Bun.sleep(10);
		expect(existsSync(marker)).toBe(true);
		controller.abort();
		const result = await pending;
		expect(result.isError).toBe(true);
		expect(result.details?.cancelled).toBe(true);
		expect(() =>
			process.kill(Number(readFileSync(marker, "utf8").trim()), 0),
		).toThrow();
	} finally {
		session.shutdown();
		rmSync(directory, { recursive: true, force: true });
	}
});

test("autoresearch is optional and its kickoff is an explicit prompt result", async () => {
	const directory = mkdtempSync(join(tmpdir(), "logician-optional-research-"));
	const tools: RegisteredTool[] = [],
		commands: RegisteredCommand[] = [];
	const api: Pick<
		ExtensionAPI,
		"registerTool" | "registerCommand" | "on" | "unload"
	> = {
		registerTool: tool => {
			tools.push(tool);
		},
		registerCommand: command => {
			commands.push(command);
		},
		on: () => () => {},
	};
	try {
		execFileSync("git", ["init", "-q", directory]);
		for (const [key, value] of [
			["user.name", "Research Fixture"],
			["user.email", "research@example.test"],
			["commit.gpgsign", "false"],
			["core.hooksPath", join(directory, "empty-hooks")],
		])
			execFileSync("git", ["-C", directory, "config", key, value]);
		mkdirSync(join(directory, "empty-hooks"));
		writeFileSync(join(directory, "baseline.txt"), "baseline");
		execFileSync("git", ["-C", directory, "add", "baseline.txt"]);
		execFileSync("git", ["-C", directory, "commit", "-qm", "baseline"]);
		expect(
			createSlashCommands({}).some(
				command => command.command === "/autoresearch",
			),
		).toBe(false);
		mkdirSync(join(directory, ".auto"));
		writeFileSync(
			join(directory, ".auto/prompt.md"),
			"Measure experiments and preserve passing checks.",
		);
		createAutoresearchExtension({ cwd: directory })(api);
		expect(tools.map(tool => tool.name)).toEqual([
			"init_experiment",
			"run_experiment",
			"log_experiment",
		]);
		const ctx = {
			cwd: directory,
			sessionId: "session",
			ui: {
				notify: () => {},
				confirm: async () => false,
				input: async () => undefined,
				select: async () => undefined,
			},
		};
		expect(await commands[0].handler("improve score", ctx)).toMatchObject({
			submitAsPrompt: true,
		});
		const toolCtx = {
			cwd: directory,
			sessionId: "session",
			toolCall: { id: "call", name: "research", arguments: "{}" },
		};
		await tools[0].execute(
			"init",
			{ name: "score", metric_name: "score" },
			toolCtx,
		);
		const result = await tools[1].execute(
			"run",
			{ command: "echo METRIC score=7" },
			toolCtx,
		);
		expect(result.details?.passed).toBe(true);
		expect(result.details?.parsedPrimary).toBe(7);
		const logged = await tools[2].execute(
			"log",
			{
				commit: execFileSync("git", ["-C", directory, "rev-parse", "HEAD"], {
					encoding: "utf8",
				}).trim(),
				status: "keep",
				metric: 7,
				description: "Measured score",
			},
			toolCtx,
		);
		expect(logged.content).toContain("Git: committed");
		const restored = new AutoresearchSession(directory);
		restored.reload();
		expect(restored.getDashboardData().rows[0]?.metric).toBe(7);
		restored.shutdown();
		expect(readFileSync(join(directory, ".auto/log.jsonl"), "utf8")).toContain(
			"score",
		);
		api.unload?.();
		expect((await tools[0].execute("closed", {}, toolCtx)).isError).toBe(true);
	} finally {
		api.unload?.();
		rmSync(directory, { recursive: true, force: true });
	}
});

test.each(["caller", "shutdown"])(
	"experiment cancellation reaches its process group (%s)",
	async owner => {
		const directory = mkdtempSync(join(tmpdir(), "logician-research-cancel-"));
		const marker = join(directory, "started");
		const session = new AutoresearchSession(directory);
		const controller = new AbortController();
		try {
			const pending = session.runExperiment(
				{
					command: "echo $$ > started; trap '' TERM; sleep 30",
					timeout_seconds: 30,
				},
				controller.signal,
			);
			const deadline = Date.now() + 2000;
			while (!existsSync(marker) && Date.now() < deadline) await Bun.sleep(10);
			expect(existsSync(marker)).toBe(true);
			if (owner === "caller") controller.abort();
			else session.shutdown();
			const result = await pending;
			expect(result.isError).toBe(true);
			expect(result.details?.cancelled).toBe(true);
			const pid = Number(readFileSync(marker, "utf8").trim());
			expect(() => process.kill(pid, 0)).toThrow();
		} finally {
			session.shutdown();
			rmSync(directory, { recursive: true, force: true });
		}
	},
);
