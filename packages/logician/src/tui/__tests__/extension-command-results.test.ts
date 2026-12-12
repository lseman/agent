import { expect, test } from "bun:test";
import type { ExtensionCommandResult } from "../../engine/index.ts";
import type { SlashCommandDef } from "../../features/commands/index.ts";
import {
	type CommandContributionCtx,
	registerRuntimeCommandContributions,
} from "../application/runtime/command-contributions.ts";

test.each([
	{
		result: { message: "Research kickoff", submitAsPrompt: true },
		submit: true,
	},
	{ result: "Research off", submit: false },
	{ result: new Error("command failed"), submit: false },
] satisfies Array<{ result: ExtensionCommandResult | Error; submit: boolean }>)(
	"extension command routes its result (submit=$submit)",
	async ({ result, submit }) => {
		let commands: SlashCommandDef[] = [];
		const turns: string[] = [],
			notices: string[] = [],
			submitted: string[] = [];
		const settled = Promise.withResolvers<void>();
		registerRuntimeCommandContributions({
			bridge: {
				getExtensionCommands: () => [
					{ name: "research", description: "Research" },
				],
				getPrompts: () => [],
				invokeExtensionCommand: async () => {
					if (result instanceof Error) throw result;
					return result;
				},
				sendMessage: async (message: string) => {
					submitted.push(message);
					settled.resolve();
				},
			},
			slashPopup: {
				getCommands: () => commands,
				setCommands: (next: SlashCommandDef[]) => {
					commands = next;
				},
			},
			transcript: {
				addTurn: (message: string) => turns.push(message),
				addSystemMessage: (message: string) => {
					notices.push(message);
					settled.resolve();
				},
				getTurns: () => [],
			},
			transcriptDisplay: { setTurns: () => {} },
			tui: { requestRender: () => {} },
		} as unknown as CommandContributionCtx);
		commands[0].bridgeHandler?.("goal");
		await settled.promise;
		if (submit) {
			expect(turns).toEqual(["Research kickoff"]);
			expect(submitted).toEqual(turns);
			expect(notices).toEqual([]);
		} else {
			expect(notices).toEqual([
				result instanceof Error
					? "Extension command failed: command failed"
					: "Research off",
			]);
			expect(submitted).toEqual([]);
			expect(turns).toEqual([]);
		}
	},
);

test("help follows the live catalog and preserves extension usage without executing it", async () => {
	const { createSlashCommands } = await import(
		"../../features/commands/index.ts"
	);
	let invoked = false;
	let commands = createSlashCommands({}, () => commands);
	const help = commands.find(command => command.command === "/help");
	if (!help) throw new Error("Missing built-in help command");
	const extension: SlashCommandDef = {
		command: "/research",
		usage: "/research <goal>",
		description: "Optional research workflow",
		dispatch: "local",
		acceptsArgs: true,
		source: "extension",
		bridgeHandler: () => {
			invoked = true;
		},
	};
	commands = [...commands, extension];
	expect(await help.handler?.("")).toContain("/research <goal>");
	expect(await help.handler?.("/research")).toBe(
		"/research <goal>\nOptional research workflow",
	);
	expect(invoked).toBe(false);
	commands = commands.filter(command => command !== extension);
	expect(await help.handler?.("/research")).toContain("No commands match");
});

test("runtime command refresh replaces contributions and preserves built-ins", () => {
	const builtin: SlashCommandDef = {
		command: "/help",
		description: "Help",
		dispatch: "local",
		acceptsArgs: true,
		source: "builtin",
	};
	let commands: SlashCommandDef[] = [builtin];
	let enabled = true;
	let description = "Original";
	const ctx = {
		bridge: {
			getExtensionCommands: () =>
				enabled
					? [
							{ name: "optional", description },
							{ name: "help", description: "Collision" },
						]
					: [],
			getPrompts: () =>
				enabled
					? [{ name: "review", slashName: "review", description: "Review" }]
					: [],
		},
		slashPopup: {
			getCommands: () => commands,
			setCommands: (next: SlashCommandDef[]) => {
				commands = next;
			},
		},
	} as unknown as CommandContributionCtx;
	registerRuntimeCommandContributions(ctx);
	expect(commands.map(command => command.command)).toEqual([
		"/help",
		"/optional",
		"/review",
	]);
	description = "Updated";
	registerRuntimeCommandContributions(ctx);
	expect(commands[1].description).toBe("Updated");
	expect(commands).toHaveLength(3);
	enabled = false;
	registerRuntimeCommandContributions(ctx);
	expect(commands).toEqual([builtin]);
});
