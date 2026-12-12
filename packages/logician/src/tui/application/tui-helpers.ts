// ── Pure helpers for LogicianTUI slash-command handling ───────────────────────

const LOOP_INTERVAL_UNIT_MS: Record<string, number> = {
	s: 1000,
	m: 60000,
	h: 3600000,
	d: 86400000,
};

export interface ParsedLoopInterval {
	value: string;
	unit: string;
	prompt: string;
	ms: number;
}

/** Parse `/loop <interval> <prompt>` args, e.g. "5m check the deploy". */
export function parseLoopInterval(args: string): ParsedLoopInterval | null {
	const match = args.match(/^(\d+)(s|m|h|d)\s+(.+)$/);
	if (!match) return null;
	const [, value, unit, prompt] = match;
	const ms = parseInt(value, 10) * (LOOP_INTERVAL_UNIT_MS[unit] ?? 60000);
	return { value, unit, prompt, ms };
}
