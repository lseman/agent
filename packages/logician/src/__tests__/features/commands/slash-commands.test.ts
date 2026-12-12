import { test } from "bun:test";
import assert from "node:assert/strict";
import {
	CATEGORY_ORDER,
	createSlashCommands,
	filterSlashCommands,
	formatSlashHelp,
} from "../../../features/commands/slash-commands.ts";

void test("bare slash returns the complete command catalog", () => {
	const commands = createSlashCommands({});
	assert.ok(commands.length > 10);
	assert.equal(filterSlashCommands(commands, "/").length, commands.length);
});

void test("command search ranks compact and boundary-aware fuzzy matches", () => {
	const commands = [
		{
			command: "/settings",
			description: "Configure Logician",
			category: "display",
		},
		{
			command: "/sessions",
			description: "Browse saved conversations",
			category: "session",
		},
		{
			command: "/status",
			description: "Show runtime details",
			category: "agent",
		},
	] as Parameters<typeof filterSlashCommands>[0];

	assert.equal(filterSlashCommands(commands, "/ssn")[0]?.command, "/sessions");
	assert.equal(
		filterSlashCommands(commands, "/saved")[0]?.command,
		"/sessions",
	);
	assert.equal(
		filterSlashCommands(commands, "/display")[0]?.command,
		"/settings",
	);
});

void test("memory administration is absent from the coding command catalog", () => {
	const commands = createSlashCommands({});
	assert.ok(
		!commands.some(
			command => command.command === "/memory" || command.command === "/obs",
		),
	);
});

void test("steer-now forces the existing steering queue without accepting text", () => {
	const commands = createSlashCommands({});
	const command = commands.find(item => item.command === "/steer-now");
	assert.ok(command);
	assert.equal(command.dispatch, "bridge");
	assert.equal(command.acceptsArgs, false);
});

void test("queue management commands are discoverable", () => {
	const commands = createSlashCommands({});
	assert.ok(commands.some(command => command.command === "/queue"));
	assert.ok(commands.some(command => command.command === "/queue-clear"));
	const drop = commands.find(command => command.command === "/queue-drop");
	assert.equal(drop?.argHint, "<number>");
});

void test("heuristic evolution is not a built-in coding command", () => {
	const commands = createSlashCommands({});
	assert.ok(!commands.some(command => command.command === "/eoh"));
});

void test("rendering demos are absent from the coding catalog", () => {
	const commands = createSlashCommands({});
	assert.ok(
		!commands.some(command =>
			["/ask-preview", "/spawn-test"].includes(command.command),
		),
	);
});

void test("help renders the live registry and supports topics", async () => {
	const commands = createSlashCommands({});
	const help = commands.find(command => command.command === "/help");
	const alias = commands.find(command => command.command === "/?");
	const full = String((await help?.handler?.("")) ?? "");
	assert.match(full, new RegExp(`Available commands \\(${commands.length}\\)`));
	assert.match(full, /\/context/);
	assert.match(full, /\/settings/);
	assert.match(
		String((await alias?.handler?.("")) ?? ""),
		/Available commands/,
	);

	const sessionHelp = formatSlashHelp(commands, "session");
	assert.match(sessionHelp, /SESSION/);
	assert.match(sessionHelp, /\/sessions/);
	assert.doesNotMatch(sessionHelp, /\/rag\s/);
});

void test("command help shows usage, subcommands, and examples without invoking handlers", () => {
	let invoked = false;
	const commands = createSlashCommands({
		setThinking: () => {
			invoked = true;
		},
	});
	for (const topic of ["thinking", " /THINKING "]) {
		const help = formatSlashHelp(commands, topic);
		assert.match(help, /^\/thinking <level>/);
		assert.match(help, /Subcommands: off, low, medium, high, xhigh/);
		assert.match(help, /Examples:\n {2}\/thinking off\n/);
		assert.match(help, /\/thinking high/);
		assert.doesNotMatch(help, /Available commands/);
	}
	assert.equal(invoked, false);
	assert.match(formatSlashHelp(commands, "/session"), /^\/session\n/);
	assert.match(formatSlashHelp(commands, "session"), /SESSION/);
	assert.match(formatSlashHelp(commands, "not-a-command"), /No commands match/);
});

void test("catalog invariants: unique names and category grouping", () => {
	const commands = createSlashCommands({});

	// Every command name is unique.
	const names = commands.map(command => command.command);
	assert.equal(new Set(names).size, names.length);

	// The catalog is grouped by category in CATEGORY_ORDER order: no command
	// from an earlier category appears after one from a later category.
	const rank = (category: string) => {
		const index = CATEGORY_ORDER.indexOf(category as never);
		return index < 0 ? CATEGORY_ORDER.length : index;
	};
	let previousRank = -1;
	for (const command of commands) {
		const categoryRank = rank(command.category ?? "misc");
		assert.ok(
			categoryRank >= previousRank,
			`/${command.command} (${command.category}) breaks CATEGORY_ORDER`,
		);
		previousRank = categoryRank;
	}
});
