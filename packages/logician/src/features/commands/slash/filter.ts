// ── Slash command fuzzy filter (popup search) ────────────────────────────────

import type { SlashCommandDef } from "./types.ts";

export function filterSlashCommands(
	commands: SlashCommandDef[],
	query: string,
	limit: number = Number.POSITIVE_INFINITY,
): SlashCommandDef[] {
	if (!query || query.length <= 1) return commands.slice(0, limit);

	const lowerQuery = query.toLowerCase().trim().replace(/^\/+/, "");
	if (!lowerQuery) return commands.slice(0, limit);
	const scored = commands
		.map((cmd, idx) => {
			const cmdName = cmd.command.toLowerCase().replace(/^\/+/, "");
			const desc = cmd.description.toLowerCase();
			const category = (cmd.category ?? "misc").toLowerCase();
			const commandScore = fuzzyFieldScore(lowerQuery, cmdName, 10_000);
			const descriptionScore = fuzzyFieldScore(lowerQuery, desc, 3_000);
			const categoryScore = fuzzyFieldScore(lowerQuery, category, 1_500);
			const score = Math.max(commandScore, descriptionScore, categoryScore);

			return score >= 0 ? { cmd, score, idx } : null;
		})
		.filter(Boolean) as { cmd: SlashCommandDef; score: number; idx: number }[];

	scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
	return scored.map(s => s.cmd).slice(0, limit);
}

/** Score a field while rewarding compact runs and word-boundary matches. */
function fuzzyFieldScore(query: string, text: string, base: number): number {
	if (text === query) return base + 4_000;
	if (text.startsWith(query))
		return base + 3_000 - (text.length - query.length);

	const containedAt = text.indexOf(query);
	if (containedAt >= 0) {
		const boundaryBonus =
			containedAt === 0 || /[\s_/-]/.test(text[containedAt - 1] ?? "")
				? 800
				: 0;
		return base + 1_800 + boundaryBonus - containedAt * 4;
	}

	let queryIndex = 0;
	let first = -1;
	let previous = -2;
	let gaps = 0;
	let consecutive = 0;
	let boundaries = 0;
	for (
		let textIndex = 0;
		textIndex < text.length && queryIndex < query.length;
		textIndex++
	) {
		if (text[textIndex] !== query[queryIndex]) continue;
		if (first < 0) first = textIndex;
		if (textIndex === previous + 1) consecutive++;
		else if (previous >= 0) gaps += textIndex - previous - 1;
		if (textIndex === 0 || /[\s_/-]/.test(text[textIndex - 1] ?? ""))
			boundaries++;
		previous = textIndex;
		queryIndex++;
	}
	if (queryIndex !== query.length) return -1;
	return (
		base + 700 + boundaries * 100 + consecutive * 35 - gaps * 12 - first * 3
	);
}
