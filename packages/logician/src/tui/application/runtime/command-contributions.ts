import type { RuntimeCommandClient } from "../../../application/index.ts";
import type { SlashCommandDef } from "../../../features/commands/index.ts";
import type { Transcript } from "../../../persistence/index.ts";
import type { SlashPopup } from "../../overlays/slash-popup.ts";
import type { TranscriptDisplay } from "../../rendering/transcript/display.ts";
import type { TuiHandle } from "../../terminal/core.ts";

export interface CommandContributionCtx {
	bridge: RuntimeCommandClient;
	slashPopup: SlashPopup;
	transcript: Transcript;
	transcriptDisplay: TranscriptDisplay;
	tui: TuiHandle;
}

/** Register runtime-discovered commands behind one contribution seam. */
export function registerRuntimeCommandContributions(
	ctx: CommandContributionCtx,
): void {
	const existing = ctx.slashPopup
		.getCommands()
		.filter(
			command => command.source !== "extension" && command.source !== "prompt",
		);
	const taken = new Set(existing.map(command => command.command));
	const additions: SlashCommandDef[] = [];

	for (const command of ctx.bridge.getExtensionCommands()) {
		const name = `/${command.name}`;
		if (taken.has(name)) continue;
		taken.add(name);
		additions.push({
			command: name,
			usage: command.usage ?? name,
			description: command.description,
			dispatch: "local",
			acceptsArgs: command.acceptsArgs ?? true,
			source: "extension",
			bridgeHandler: args => {
				void ctx.bridge
					.invokeExtensionCommand(command.name, args)
					.then(async result => {
						if (result && typeof result === "object" && result.submitAsPrompt) {
							ctx.transcript.addTurn(result.message);
							ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
							ctx.tui.requestRender();
							await ctx.bridge.sendMessage(result.message);
							return;
						}
						const message =
							typeof result === "string" ? result : result?.message;
						if (message) ctx.transcript.addSystemMessage(message);
						ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
						ctx.tui.requestRender();
					})
					.catch(error => {
						ctx.transcript.addSystemMessage(
							`Extension command failed: ${error instanceof Error ? error.message : String(error)}`,
						);
						ctx.transcriptDisplay.setTurns(ctx.transcript.getTurns());
						ctx.tui.requestRender();
					});
			},
		});
	}

	for (const prompt of ctx.bridge.getPrompts()) {
		const name = `/${prompt.slashName}`;
		if (taken.has(name)) continue;
		taken.add(name);
		additions.push({
			command: name,
			usage: `${name}${prompt.argumentHint ? ` ${prompt.argumentHint}` : ""}`,
			description: `Prompt: ${prompt.description.slice(0, 80)}`,
			source: "prompt",
			dispatch: "local",
			acceptsArgs: true,
			bridgeHandler: args => {
				ctx.bridge.invokePrompt(prompt.name, args);
			},
		});
	}

	ctx.slashPopup.setCommands([...existing, ...additions]);
}
