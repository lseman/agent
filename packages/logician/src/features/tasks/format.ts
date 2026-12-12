import type { TaskPhase } from "./state.ts";

/** One-based ASCII roman numeral for display (I, II, III, IV, …). */
function phaseRomanNumeral(oneBasedIndex: number): string {
	const numerals = [
		"",
		"I",
		"II",
		"III",
		"IV",
		"V",
		"VI",
		"VII",
		"VIII",
		"IX",
		"X",
	];
	if (oneBasedIndex > 0 && oneBasedIndex <= 10) return numerals[oneBasedIndex];
	const tens = Math.floor((oneBasedIndex - 1) / 10);
	const ones = (oneBasedIndex - 1) % 10;
	const tensStr = tens > 0 ? "X".repeat(tens) : "";
	const onesStr = ones > 0 ? numerals[ones + 1] : "";
	return `${tensStr}${onesStr}`;
}

/** Format phase display name with roman numeral. */
function formatPhaseDisplayName(name: string, oneBasedIndex: number): string {
	return `${phaseRomanNumeral(oneBasedIndex)}. ${name}`;
}

/** Format progress for a phase header: `(N done / M total)`. */
function formatPhaseProgress(phase: TaskPhase): string {
	const done = phase.tasks.filter(
		t => t.status === "completed" || t.status === "abandoned",
	).length;
	return `(${done}/${phase.tasks.length})`;
}

export function formatSummary(phases: TaskPhase[], errors: string[]): string {
	if (errors.length > 0) return errors.join("\n");

	if (phases.length === 0) return "No tasks.";

	const lines: string[] = [];
	for (let i = 0; i < phases.length; i++) {
		const phase = phases[i];
		const done = phase.tasks.filter(
			t => t.status === "completed" || t.status === "abandoned",
		).length;
		const active = phase.tasks.filter(t => t.status === "in_progress").length;
		lines.push(
			`${formatPhaseDisplayName(phase.name, i + 1)} ${formatPhaseProgress(phase)} (${done} done, ${active} active)`,
		);
	}
	return lines.join("\n");
}

// ── Markdown round-trip ───────────────────────────────────────────────────────

/** Build the markdown checklist representation of the todo phases. */
export function phasesToMarkdown(phases: TaskPhase[]): string {
	if (phases.length === 0) return "";
	const lines: string[] = [];
	for (const phase of phases) {
		lines.push(`# ${phase.name}`);
		for (const task of phase.tasks) {
			const check = task.status === "completed" ? "[x]" : "[ ]";
			lines.push(
				`- ${check} ${task.content}${task.blocker ? ` (blocked: ${task.blocker})` : ""}`,
			);
		}
		lines.push("");
	}
	return lines.join("\n");
}

/** Parse a markdown checklist back into todo phases. */
export function markdownToPhases(md: string): {
	phases: TaskPhase[];
	errors: string[];
} {
	const phases: TaskPhase[] = [];
	const errors: string[] = [];
	const lines = md.split("\n");
	let currentPhase: TaskPhase | null = null;

	for (const rawLine of lines) {
		const line = rawLine.trim();

		if (line.startsWith("# ")) {
			const name = line.slice(2).trim();
			if (currentPhase) phases.push(currentPhase);
			currentPhase = { name, tasks: [] };
			continue;
		}

		if (!currentPhase) continue;

		const match = line.match(/^- \[([ xX])\] (.+)$/);
		if (match) {
			const done = match[1].toLowerCase() === "x";
			let content = match[2].trim();
			let blocker: string | undefined;

			const blockerMatch = content.match(/^(.+)\s*\(blocked: (.+)\)$/);
			if (blockerMatch) {
				content = blockerMatch[1].trim();
				blocker = blockerMatch[2];
			}

			currentPhase.tasks.push({
				content,
				status: done ? "completed" : "pending",
				...(blocker ? { blocker } : {}),
			});
		}
	}

	if (currentPhase) phases.push(currentPhase);
	return { phases, errors };
}

// ── View operation ────────────────────────────────────────────────────────────

export function formatTaskView(phases: TaskPhase[]): string {
	if (phases.length === 0) return "No tasks.";

	const lines: string[] = [];
	for (let i = 0; i < phases.length; i++) {
		const phase = phases[i];
		const done = phase.tasks.filter(
			t => t.status === "completed" || t.status === "abandoned",
		).length;
		const active = phase.tasks.filter(t => t.status === "in_progress").length;
		lines.push(
			`${formatPhaseDisplayName(phase.name, i + 1)} ${formatPhaseProgress(phase)} (${done} done, ${active} active)`,
		);
		for (const t of phase.tasks) {
			const mark: Record<string, string> = {
				pending: "○",
				in_progress: "→",
				completed: "✓",
				abandoned: "✕",
				blocked: "◉",
			};
			const dep = t.blocker ? ` [blocked by: ${t.blocker}]` : "";
			const det = t.details ? ` [${t.details}]` : "";
			lines.push(`  ${mark[t.status] ?? "?"} ${t.content}${dep}${det}`);
			for (const note of t.notes ?? []) lines.push(`    - ${note}`);
		}
		lines.push("");
	}
	return lines.join("\n");
}
