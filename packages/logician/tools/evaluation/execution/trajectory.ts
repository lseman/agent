import type { TrialMetrics } from "../contracts/types.ts";

export function trajectorySummary(output: string): {
	declaration: boolean | null;
	metrics: Partial<TrialMetrics>;
} {
	for (const line of output.split("\n").reverse()) {
		try {
			const entry: unknown = JSON.parse(line);
			if (
				!entry ||
				typeof entry !== "object" ||
				!("type" in entry) ||
				entry.type !== "metadata" ||
				!("meta" in entry) ||
				!entry.meta ||
				typeof entry.meta !== "object"
			)
				continue;
			const meta = entry.meta as Record<string, unknown>;
			const metrics: Partial<TrialMetrics> = {};
			for (const [key, source] of [
				["toolCalls", "tool_calls"],
				["contextTokens", "context_tokens"],
				["permissionRequests", "permission_requests"],
				["compactions", "compactions"],
				["retries", "retries"],
			] as const) {
				const value = meta[source];
				if (
					typeof value === "number" &&
					Number.isSafeInteger(value) &&
					value >= 0
				)
					metrics[key] = value;
			}
			if (typeof meta.model === "string") metrics.model = meta.model;
			return {
				declaration:
					typeof meta.status === "string" ? meta.status === "completed" : null,
				metrics,
			};
		} catch {
			/* Diagnostics are retained in artifacts, but are not metadata. */
		}
	}
	return { declaration: null, metrics: {} };
}
