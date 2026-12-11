import { getSettingSpec } from "../../configuration/settings-schema.ts";
import { getReasonerMeta } from "../../features/reasoning/registry.ts";
import type { RuntimeSettingsPatch } from "../types.ts";

export const RUNTIME_TOGGLE_KEYS = [
	"duplicateGuardEnabled",
	"failureGuardEnabled",
	"progressStopEnabled",
	"continuationEnabled",
	"autoRetryEnabled",
	"proactiveCompactionEnabled",
	"postEditDiagnostics",
	"rtkProxyEnabled",
	"graphicianEnabled",
	"fffgrepEnabled",
	"legroomEnabled",
	"memoriamEnabled",
] as const;
export type RuntimeToggleKey = (typeof RUNTIME_TOGGLE_KEYS)[number];
const scalarKeys = [
	"thinkingLevel",
	"temperature",
	"inferenceMode",
	"maxTokens",
	"maxIterations",
	"executionProfile",
] as const;
const booleans = new Set<string>([...RUNTIME_TOGGLE_KEYS, "steeringInterrupt"]);
const allowed = new Set<string>([
	...booleans,
	...scalarKeys,
	"reasonerId",
	"guardMode",
]);

/** Validate the complete mutation before any capability receives a side effect. */
export function parseRuntimeSettingsPatch(raw: unknown): RuntimeSettingsPatch {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new Error("Settings patch must be an object");
	const values: Record<string, unknown> = { ...raw };
	for (const [key, value] of Object.entries(values)) {
		if (!allowed.has(key)) throw new Error(`Unknown runtime setting '${key}'`);
		if (value === undefined) continue;
		if (booleans.has(key)) {
			if (typeof value !== "boolean")
				throw new Error(`${key} must be a boolean`);
		} else if (key === "guardMode") {
			if (typeof value !== "string" || !["auto", "on", "off"].includes(value))
				throw new Error("guardMode must be auto, on, or off");
		} else if (key === "reasonerId") {
			if (typeof value !== "string")
				throw new Error("reasonerId must be a string");
			const id = value.trim().toLowerCase();
			if (id !== "none" && !getReasonerMeta(id))
				throw new Error(`Unknown reasoner '${value}'`);
			values[key] = id;
		} else {
			const spec = getSettingSpec(key);
			if (spec?.type === "number") {
				if (
					typeof value !== "number" ||
					!Number.isFinite(value) ||
					(spec.integer && !Number.isSafeInteger(value)) ||
					(spec.min !== undefined &&
						(spec.minExclusive ? value <= spec.min : value < spec.min)) ||
					(spec.max !== undefined && value > spec.max)
				)
					throw new Error(`${key} is outside its numeric settings contract`);
			} else if (spec?.type === "enum") {
				if (typeof value !== "string" || !spec.enum?.includes(value))
					throw new Error(`${key} must be one of: ${spec.enum?.join(", ")}`);
			} else throw new Error(`No runtime settings contract for '${key}'`);
		}
	}
	return values as RuntimeSettingsPatch;
}
