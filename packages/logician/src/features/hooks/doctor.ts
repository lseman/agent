import type { HookDiagnostic } from "../../engine/hooks/diagnostics.ts";

export function diagnoseHooks({
	hooks,
	diagnostics,
}: {
	hooks: HookDiagnostic[];
	diagnostics: string[];
}) {
	const errors = [...diagnostics],
		warnings: string[] = [];
	const groups = new Map<string, HookDiagnostic[]>();
	for (const hook of hooks) {
		if (!hook.enabled) {
			warnings.push(
				`${hook.id} is disabled (${hook.disabledReason ?? "this session"}).`,
			);
			continue;
		}
		if (hook.nativeId === undefined && hook.matcher && hook.matcher !== "*") {
			try {
				new RegExp(hook.matcher, "i");
			} catch {
				errors.push(`${hook.id} has an invalid matcher in ${hook.source}.`);
			}
		}
		if (hook.last && hook.last.status !== "completed")
			warnings.push(`${hook.id} last run ${hook.last.status}.`);
		const key = JSON.stringify([hook.event, hook.matcher || "*"]);
		const group = groups.get(key) ?? [];
		group.push(hook);
		groups.set(key, group);
	}
	for (const group of groups.values()) {
		if (new Set(group.map(h => h.failurePolicy)).size > 1)
			warnings.push(
				`Mixed failure policies for ${group[0]?.event} on ${group[0]?.matcher || "*"} — review registration order for ${group.map(h => h.id).join(", ")}.`,
			);
	}
	return { ok: errors.length === 0, checked: hooks.length, errors, warnings };
}

export function doctorText(report: ReturnType<typeof diagnoseHooks>) {
	return [
		`Checked ${report.checked} handlers. ${report.errors.length} errors, ${report.warnings.length} warnings.`,
		...report.errors.map(e => `Error · ${e}`),
		...report.warnings.map(w => `Warning · ${w}`),
	].join("\n");
}
