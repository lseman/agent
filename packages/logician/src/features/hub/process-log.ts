import { StringDecoder } from "node:string_decoder";

/** Bounded recent output with absolute line cursors and incremental UTF-8 decoding. */
export class ProcessLog {
	private lines: string[] = [];
	private pending = "";
	private characters = 0;
	private base = 0;
	private truncated = false;
	private finished = false;
	private readonly decoders = [
		new StringDecoder("utf8"),
		new StringDecoder("utf8"),
	] as const;

	constructor(
		private readonly maxCharacters = 1_048_576,
		private readonly maxLines = 10_000,
	) {
		if (
			!Number.isSafeInteger(maxCharacters) ||
			maxCharacters < 2 ||
			!Number.isSafeInteger(maxLines) ||
			maxLines < 1
		)
			throw new Error("Invalid process log limits");
	}

	append(data: Buffer | string, stream: 0 | 1 = 0): void {
		if (this.finished) return;
		this.appendText(
			typeof data === "string" ? data : this.decoders[stream].write(data),
		);
	}

	finish(): void {
		if (this.finished) return;
		for (const decoder of this.decoders) this.appendText(decoder.end());
		if (this.pending) {
			this.lines.push(this.pending);
			this.pending = "";
		}
		this.finished = true;
		this.trim();
	}

	private appendText(text: string): void {
		if (!text) return;
		this.characters += text.length;
		const parts = (this.pending + text).split("\n");
		this.pending = parts.pop() ?? "";
		for (const line of parts) {
			const retained = this.tail(line, this.maxCharacters - 1);
			this.characters -= line.length - retained.length;
			this.lines.push(retained);
		}
		this.trim();
	}

	private tail(text: string, limit: number): string {
		if (text.length <= limit) return text;
		let start = text.length - limit;
		const code = text.charCodeAt(start);
		if (code >= 0xdc00 && code <= 0xdfff) start++;
		this.truncated = true;
		return text.slice(start);
	}

	private trim(): void {
		let drop = 0;
		while (
			drop < this.lines.length &&
			(this.characters > this.maxCharacters ||
				this.lines.length - drop > this.maxLines)
		) {
			this.characters -= (this.lines[drop]?.length ?? 0) + 1;
			drop++;
		}
		if (drop) {
			this.lines = this.lines.slice(drop);
			this.base += drop;
			this.truncated = true;
		}
		if (this.pending.length > this.maxCharacters) {
			this.pending = this.tail(this.pending, this.maxCharacters);
			this.characters = this.pending.length;
			this.truncated = true;
		}
	}

	get text(): string {
		return [...this.lines, ...(this.pending ? [this.pending] : [])].join("\n");
	}

	read(cursor = 0, count = 100) {
		const end = this.base + this.lines.length;
		const start = Math.min(
			end,
			Math.max(
				this.base,
				Number.isFinite(cursor) ? Math.floor(cursor) : this.base,
			),
		);
		const limit = Number.isFinite(count)
			? Math.min(this.maxLines, Math.max(0, Math.floor(count)))
			: 100;
		const lines = this.lines.slice(
			start - this.base,
			start - this.base + limit,
		);
		const next = start + lines.length;
		const partial =
			!this.finished && !!this.pending && next === end && lines.length < limit;
		if (partial) lines.push(this.pending);
		return {
			lines,
			cursor: next,
			totalLines: end + (this.pending ? 1 : 0),
			droppedLines: this.base,
			truncated: this.truncated,
			partial,
		};
	}
}
