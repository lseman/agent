import { BackendError } from "./backend-errors.ts";

export const DEFAULT_MAX_SSE_EVENT_BYTES = 8 * 1024 * 1024;

/** Incremental UTF-8 SSE data framing; event metadata/reconnection are not used. */
export class SseDataDecoder {
	private readonly decoder = new TextDecoder();
	private line = "";
	private lineBytes = 0;
	private data: string[] = [];
	private dataBytes = 0;
	private skipLineFeed = false;

	constructor(private readonly maxEventBytes = DEFAULT_MAX_SSE_EVENT_BYTES) {
		if (!Number.isSafeInteger(maxEventBytes) || maxEventBytes < 1)
			throw new RangeError(
				"SSE event byte limit must be a positive safe integer",
			);
	}

	push(bytes: Uint8Array): string[] {
		let text = this.decoder.decode(bytes, { stream: true });
		if (!text) return [];
		if (this.skipLineFeed && text.startsWith("\n")) text = text.slice(1);
		this.skipLineFeed = text.endsWith("\r");
		const events: string[] = [];
		let offset = 0;
		const endings = /\r\n|\r|\n/g;
		let match = endings.exec(text);
		while (match !== null) {
			this.append(text.slice(offset, match.index));
			this.processLine(events);
			offset = endings.lastIndex;
			match = endings.exec(text);
		}
		this.append(text.slice(offset));
		return events;
	}

	private append(fragment: string): void {
		const bytes = this.lineBytes + Buffer.byteLength(fragment);
		this.checkBound(this.dataBytes + bytes);
		this.line += fragment;
		this.lineBytes = bytes;
	}

	private checkBound(bytes: number): void {
		if (bytes > this.maxEventBytes)
			throw new BackendError({
				category: "client",
				message: `Provider SSE event exceeds ${this.maxEventBytes} retained UTF-8 bytes`,
			});
	}

	private processLine(events: string[]): void {
		const line = this.line;
		this.line = "";
		this.lineBytes = 0;
		if (line === "") {
			if (this.data.length) events.push(this.data.join("\n"));
			this.data = [];
			this.dataBytes = 0;
			return;
		}
		if (line.startsWith(":")) return;
		const colon = line.indexOf(":");
		const field = colon < 0 ? line : line.slice(0, colon);
		if (field !== "data") return;
		let value = colon < 0 ? "" : line.slice(colon + 1);
		if (value.startsWith(" ")) value = value.slice(1);
		this.dataBytes += Buffer.byteLength(value) + 1;
		this.checkBound(this.dataBytes);
		this.data.push(value);
	}
}
