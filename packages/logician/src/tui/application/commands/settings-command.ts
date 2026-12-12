import {
	getEnumValues,
	saveConfigField,
	saveConfigNestedField,
} from "../../../configuration/index.ts";
import { parseSettingsNumber } from "../settings-input.ts";
import type { SlashCommandsCtx } from "./context.ts";

type SettingsCommandContext = Pick<
	SlashCommandsCtx,
	| "bridge"
	| "openSettingsSelector"
	| "applyThinkingLevel"
	| "setInferenceMode"
	| "setExecutionProfile"
>;

/** Own validation, application, and persistence for textual /settings input. */
export function handleSettingsCommand(
	ctx: SettingsCommandContext,
	raw: unknown,
): string {
	const args = String(raw ?? "").trim();
	if (!args) {
		void ctx.openSettingsSelector();
		return "";
	}
	const [key, ...parts] = args.split(/\s+/);
	const value = parts.join(" ");
	const normalizedValue = value.toLowerCase();
	const on = value.toLowerCase() === "on";
	switch (key.toLowerCase()) {
		case "thinking":
			if (!value) return "Usage: /settings thinking <level>";
			ctx.applyThinkingLevel(value);
			return `Thinking level: ${value}`;
		case "model":
			if (!value) return "Usage: /settings model <name>";
			ctx.bridge.models.select(value);
			saveConfigField("model", value);
			return `Model: ${value}`;
		case "model-cycle":
		case "model_cycle":
			return `Model: ${ctx.bridge.models.cycle() ?? "unchanged"}`;
		case "temp": {
			const number = parseSettingsNumber(value, { min: 0, max: 2 });
			if (number === undefined) return "Temperature must be between 0 and 2.";
			ctx.bridge.updateSettings({ temperature: number });
			saveConfigField("temperature", number);
			return `Temperature: ${number}`;
		}
		case "max-tokens":
		case "max_tokens": {
			const number = parseSettingsNumber(value, { integer: true, min: 1 });
			if (number === undefined) return "Max tokens must be a positive integer.";
			ctx.bridge.updateSettings({ maxTokens: number });
			saveConfigField("maxTokens", number);
			return `Max tokens: ${number}`;
		}
		case "max-iterations":
		case "max_iterations": {
			const number = parseSettingsNumber(value, { integer: true, min: 1 });
			if (number === undefined)
				return "Max iterations must be a positive integer.";
			ctx.bridge.updateSettings({ maxIterations: number });
			saveConfigField("maxIterations", number);
			return `Max iterations: ${number}`;
		}
		case "permissions":
			if (!(getEnumValues("permissionMode") ?? []).includes(value))
				return "Usage: /settings permissions <acceptAll|acceptEdits|ask|plan>";
			ctx.bridge.setPermissionMode(
				value as "acceptAll" | "acceptEdits" | "ask" | "plan",
			);
			saveConfigField("permissionMode", value);
			return `Permission mode: ${value}`;
		case "guards":
			if (!["on", "off", "auto"].includes(value.toLowerCase()))
				return "Usage: /settings guards <auto|on|off>";
			ctx.bridge.updateSettings({
				guardMode: value.toLowerCase() as "auto" | "on" | "off",
			});
			saveConfigField(
				"guardsEnabled",
				value.toLowerCase() === "auto" ? undefined : on,
			);
			return `Guards: ${value.toLowerCase()}`;
		case "compaction":
			if (!["on", "off"].includes(normalizedValue))
				return "Usage: /settings compaction <on|off>";
			ctx.bridge.updateSettings({ proactiveCompactionEnabled: on });
			saveConfigNestedField("compaction", "enabled", on);
			return `Compaction: ${on ? "on" : "off"}`;
		case "diagnostics":
		case "post-edit-diagnostics":
			if (!["on", "off"].includes(normalizedValue))
				return "Usage: /settings diagnostics <on|off>";
			ctx.bridge.updateSettings({ postEditDiagnostics: on });
			saveConfigField("postEditDiagnostics", on);
			return `Post-edit diagnostics: ${on ? "on" : "off"}`;
		case "inference-mode":
		case "inference_mode": {
			const modes = getEnumValues("inferenceMode") ?? [];
			if (!value) {
				return `Usage: /settings inference-mode <mode>\n\nValid: ${modes.join(", ")}`;
			}
			if (!modes.includes(value.toLowerCase())) {
				return `Invalid mode "${value}". Valid: ${modes.join(", ")}`;
			}
			ctx.setInferenceMode(normalizedValue);
			return `Inference mode: ${normalizedValue}`;
		}
		case "execution-policy":
		case "execution_policy": {
			const normalized =
				normalizedValue === "auto" ? "autonomous" : normalizedValue;
			const valid: Array<"autonomous" | "minimal"> = ["autonomous", "minimal"];
			if (!value) {
				return `Usage: /settings execution-policy <mode>\n\nValid: ${valid.join(", ")}`;
			}
			if (!valid.includes(normalized as (typeof valid)[number])) {
				return `Invalid policy "${value}". Valid: ${valid.join(", ")}`;
			}
			ctx.setExecutionProfile(normalized as "autonomous" | "minimal");
			return `Execution mode: ${normalized === "autonomous" ? "auto" : "minimal"}`;
		}
		default:
			return `Unknown setting "${key}". Use /settings to list available settings.`;
	}
}
