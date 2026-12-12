/** Removes one shell completion frame while retaining only a possible split frame. */
export class TerminalOutputDecoder {
	private pending = Buffer.alloc(0);
	private readonly prefix: Buffer;
	private readonly completion: RegExp;

	constructor(executionId: string) {
		if (!/^[a-f0-9]+$/.test(executionId))
			throw new Error("Invalid terminal execution ID");
		this.prefix = Buffer.from(`__LOGICIAN_DELIM_${executionId}_`);
		this.completion = new RegExp(
			`${this.prefix.toString()}([0-9]{1,3})__\\r?\\n`,
		);
	}

	push(chunk: Buffer): { output: Buffer; exitCode?: number } {
		const bytes = this.pending.length
			? Buffer.concat([this.pending, chunk])
			: chunk;
		const text = bytes.toString("latin1");
		const match = this.completion.exec(text);
		if (match) {
			this.pending = Buffer.alloc(0);
			return {
				output: bytes.subarray(0, match.index),
				exitCode: Number(match[1]),
			};
		}
		// Only a suffix that could become a completion frame needs to survive.
		let retained = 0;
		const start = bytes.lastIndexOf(this.prefix);
		if (
			start >= 0 &&
			bytes.length - start <= this.prefix.length + 8 &&
			/^[0-9]{0,3}_{0,2}\r?$/.test(text.slice(start + this.prefix.length))
		) {
			retained = bytes.length - start;
		} else {
			for (
				let length = Math.min(bytes.length, this.prefix.length - 1);
				length > 0;
				length--
			) {
				if (
					bytes
						.subarray(bytes.length - length)
						.equals(this.prefix.subarray(0, length))
				) {
					retained = length;
					break;
				}
			}
		}
		this.pending = Buffer.from(bytes.subarray(bytes.length - retained));
		return { output: bytes.subarray(0, bytes.length - retained) };
	}

	flush(): Buffer {
		const bytes = this.pending;
		this.pending = Buffer.alloc(0);
		return bytes;
	}
}
