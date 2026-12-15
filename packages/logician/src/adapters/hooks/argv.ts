/** POSIX-style quoting for subprocess argv, without shell evaluation. */
export function hookArgv(command: string): string[] {
	const args: string[] = [];
	let word = "";
	let quote: string | undefined;
	let escaped = false;
	let started = false;
	for (const ch of command) {
		if (escaped) {
			word += ch;
			escaped = false;
			started = true;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			escaped = true;
			started = true;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = undefined;
			else word += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			started = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (started) {
				args.push(word);
				word = "";
				started = false;
			}
			continue;
		}
		word += ch;
		started = true;
	}
	if (quote || escaped) throw new Error("Unterminated hook command quoting");
	if (started) args.push(word);
	if (!args.length) throw new Error("Empty hook command");
	return args;
}
