import { StringDecoder } from "node:string_decoder";

interface ObjectFrame {
	name: string | undefined;
	key: string | undefined;
	expectingKey: boolean;
}

/** Select a bounded line preview before JSON.parse sees rg's potentially huge record.
 * Arrays (rg submatch payloads) are not used by the search adapter and are discarded.
 */
export class GrepJsonPreview {
	private readonly decoder = new StringDecoder("utf8");
	private frame = "";
	private readonly objects: ObjectFrame[] = [];
	private inString = false;
	private keyString = false;
	private keyToken = "";
	private preview = false;
	private stringLimit = 0;
	private units = 0;
	private escape = "";
	private unicodeRemaining = 0;
	private arrayDepth = 0;
	private arrayString = false;
	private arrayEscape = false;
	private stopped = false;

	constructor(
		private readonly record: (json: string) => boolean | undefined,
		private readonly maxMetadataChars = 64 * 1024,
		private readonly previewUnits = 501,
	) {
		if (
			![maxMetadataChars, previewUnits].every(
				value => Number.isSafeInteger(value) && value > 0,
			)
		)
			throw new Error("JSON preview limits must be positive safe integers");
	}

	write(chunk: Buffer): void {
		if (!this.stopped) this.consume(this.decoder.write(chunk));
	}

	finish(): void {
		if (this.stopped) return;
		this.consume(this.decoder.end());
		if (this.frame.trim()) this.line();
	}

	stop(): void {
		this.stopped = true;
		this.frame = "";
		this.objects.length = 0;
		this.keyToken = "";
		this.escape = "";
	}

	private append(text: string): void {
		if (this.frame.length + text.length > this.maxMetadataChars)
			throw new Error(
				`ripgrep JSON metadata exceeds ${this.maxMetadataChars} characters`,
			);
		this.frame += text;
	}

	private unit(raw: string): void {
		if (!this.preview || this.units < this.stringLimit) this.append(raw);
		this.units++;
		if (this.keyString) this.keyToken += raw;
	}

	private line(): void {
		if (this.inString || this.arrayDepth || this.objects.length)
			throw new Error("Incomplete ripgrep JSON record");
		const json = this.frame;
		this.frame = "";
		if (json.trim() && this.record(json) === false) this.stop();
	}

	private consume(text: string): void {
		for (let index = 0; index < text.length; index++) {
			if (this.stopped) return;
			// Complete small frames can use the native JSON parser. The size gate
			// comes first; huge or fragmented records stay on the streaming path.
			if (
				!this.frame &&
				!this.inString &&
				!this.arrayDepth &&
				!this.objects.length
			) {
				const end = text.indexOf("\n", index);
				if (end >= index && end - index <= this.maxMetadataChars) {
					const raw = text.slice(index, end);
					if (raw.trim()) {
						const event = JSON.parse(raw);
						if (event?.data?.lines) {
							const lines = event.data.lines;
							if (typeof lines.text === "string")
								lines.text = lines.text.slice(0, this.previewUnits);
							if (typeof lines.bytes === "string")
								lines.bytes = lines.bytes.slice(
									0,
									Math.ceil((this.previewUnits * 4) / 3) * 4,
								);
						}
						if (Array.isArray(event?.data?.submatches))
							event.data.submatches = [];
						const json = JSON.stringify(event);
						if (json.length > this.maxMetadataChars)
							throw new Error(
								`ripgrep JSON metadata exceeds ${this.maxMetadataChars} characters`,
							);
						if (this.record(json) === false) this.stop();
					}
					index = end;
					continue;
				}
			}
			const char = text[index] ?? "";
			if (char === "\n") {
				this.line();
				continue;
			}
			if (this.arrayDepth) {
				if (this.arrayString) {
					if (this.arrayEscape) this.arrayEscape = false;
					else if (char === "\\") this.arrayEscape = true;
					else if (char === '"') this.arrayString = false;
				} else if (char === '"') this.arrayString = true;
				else if (char === "[") {
					if (++this.arrayDepth > 64)
						throw new Error("ripgrep JSON nesting exceeds 64 levels");
				} else if (char === "]") this.arrayDepth--;
				continue;
			}
			if (this.inString) {
				if (this.unicodeRemaining) {
					if (!/[0-9a-f]/i.test(char))
						throw new Error("Invalid JSON Unicode escape from ripgrep");
					this.escape += char;
					if (--this.unicodeRemaining === 0) {
						this.unit(this.escape);
						this.escape = "";
					}
				} else if (this.escape) {
					this.escape += char;
					if (char === "u") this.unicodeRemaining = 4;
					else {
						if (!'"\\/bfnrt'.includes(char))
							throw new Error("Invalid JSON escape from ripgrep");
						this.unit(this.escape);
						this.escape = "";
					}
				} else if (char === "\\") this.escape = char;
				else if (char === '"') {
					this.append(char);
					this.inString = false;
					if (this.keyString) {
						const object = this.objects.at(-1);
						if (!object) throw new Error("Unexpected JSON key from ripgrep");
						object.key = JSON.parse(`"${this.keyToken}"`);
						object.expectingKey = false;
					}
					this.keyToken = "";
				} else {
					if (char < " ")
						throw new Error("Unescaped control character from ripgrep");
					this.unit(char);
				}
				continue;
			}
			const object = this.objects.at(-1);
			if (char === '"') {
				this.keyString = object?.expectingKey === true;
				this.preview =
					!this.keyString &&
					object?.name === "lines" &&
					(object.key === "text" || object.key === "bytes");
				this.stringLimit =
					object?.key === "bytes"
						? Math.ceil((this.previewUnits * 4) / 3) * 4
						: this.previewUnits;
				this.units = 0;
				this.keyToken = "";
				this.inString = true;
			} else if (char === "{") {
				if (this.objects.length >= 64)
					throw new Error("ripgrep JSON nesting exceeds 64 levels");
				this.objects.push({
					name: object?.key,
					key: undefined,
					expectingKey: true,
				});
			} else if (char === "}") this.objects.pop();
			else if (char === "," && object) object.expectingKey = true;
			else if (char === "[") {
				this.append("[]");
				this.arrayDepth = 1;
				continue;
			}
			this.append(char);
		}
	}
}
