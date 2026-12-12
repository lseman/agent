// ── Truncation utilities & OutputAccumulator ──────────────────────────────────
// Two independent limits — whichever is hit first wins:
//   - Line limit  (default 2000 lines)
//   - Byte limit  (default 50KB)
// Never returns partial lines (except the tail-truncation edge case).
// Ported from pi (packages/coding-agent/src/agent/tools/truncate.ts).

import { randomBytes } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { DEFAULT_TRUNCATION } from "../engine/contracts/config.ts";
import {
	captureBudget,
	MAX_CAPTURE_FILE_BYTES,
	type ResourceBudget,
} from "./resource-budget.ts";

// ── Constants ─────────────────────────────────────────────────────────────────

export const DEFAULT_MAX_LINES = DEFAULT_TRUNCATION.maxLines;
export const DEFAULT_MAX_BYTES = 50 * 1024; // 50KB
export const MAX_FULL_TEXT_BYTES = 1024 * 1024;
export const MAX_PENDING_CAPTURE_BYTES = 1024 * 1024;
export const GREP_MAX_LINE_LENGTH = DEFAULT_TRUNCATION.grepLineMaxChars;

// ── Types ─────────────────────────────────────────────────────────────────────

export interface TruncationResult {
	content: string;
	truncated: boolean;
	truncatedBy: "lines" | "bytes" | null;
	totalLines: number;
	totalBytes: number;
	outputLines: number;
	outputBytes: number;
	/** Only set by tail truncation when the kept line had to be cut mid-line. */
	lastLinePartial: boolean;
	/** Head truncation: first line alone exceeded the byte limit. */
	firstLineExceedsLimit: boolean;
	maxLines: number;
	maxBytes: number;
}

export interface TruncationOptions {
	maxLines?: number;
	maxBytes?: number;
}

export interface OutputAccumulatorOptions {
	maxLines?: number;
	maxBytes?: number;
	tempFilePrefix?: string;
	budget?: ResourceBudget;
	maxFileBytes?: number;
}

export interface OutputSnapshot {
	content: string;
	truncation: TruncationResult;
	fullOutputPath?: string;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function splitLinesForCounting(content: string): string[] {
	if (content.length === 0) return [];
	const lines = content.split("\n");
	if (content.endsWith("\n")) lines.pop();
	return lines;
}

export function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf-8");
}

// ── Head truncation (keep first N lines/bytes) ────────────────────────────────

export function truncateHead(
	content: string,
	options: TruncationOptions = {},
): TruncationResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

	const totalBytes = Buffer.byteLength(content, "utf-8");
	const lines = splitLinesForCounting(content);
	const totalLines = lines.length;

	if (totalLines <= maxLines && totalBytes <= maxBytes) {
		return {
			content,
			truncated: false,
			truncatedBy: null,
			totalLines,
			totalBytes,
			outputLines: totalLines,
			outputBytes: totalBytes,
			lastLinePartial: false,
			firstLineExceedsLimit: false,
			maxLines,
			maxBytes,
		};
	}

	const firstLineBytes = Buffer.byteLength(lines[0] ?? "", "utf-8");
	if (firstLineBytes > maxBytes) {
		return {
			content: "",
			truncated: true,
			truncatedBy: "bytes",
			totalLines,
			totalBytes,
			outputLines: 0,
			outputBytes: 0,
			lastLinePartial: false,
			firstLineExceedsLimit: true,
			maxLines,
			maxBytes,
		};
	}

	const outputLinesArr: string[] = [];
	let outputBytesCount = 0;
	let truncatedBy: "lines" | "bytes" = "lines";

	for (let i = 0; i < lines.length && i < maxLines; i++) {
		const lineBytes = Buffer.byteLength(lines[i], "utf-8") + (i > 0 ? 1 : 0);
		if (outputBytesCount + lineBytes > maxBytes) {
			truncatedBy = "bytes";
			break;
		}
		outputLinesArr.push(lines[i]);
		outputBytesCount += lineBytes;
	}

	if (outputLinesArr.length >= maxLines && outputBytesCount <= maxBytes) {
		truncatedBy = "lines";
	}

	const outputContent = outputLinesArr.join("\n");
	return {
		content: outputContent,
		truncated: true,
		truncatedBy,
		totalLines,
		totalBytes,
		outputLines: outputLinesArr.length,
		outputBytes: Buffer.byteLength(outputContent, "utf-8"),
		lastLinePartial: false,
		firstLineExceedsLimit: false,
		maxLines,
		maxBytes,
	};
}

// ── Tail truncation (keep last N lines/bytes) ─────────────────────────────────

export function truncateTail(
	content: string,
	options: TruncationOptions = {},
): TruncationResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

	const totalBytes = Buffer.byteLength(content, "utf-8");
	const lines = splitLinesForCounting(content);
	const totalLines = lines.length;

	if (totalLines <= maxLines && totalBytes <= maxBytes) {
		return {
			content,
			truncated: false,
			truncatedBy: null,
			totalLines,
			totalBytes,
			outputLines: totalLines,
			outputBytes: totalBytes,
			lastLinePartial: false,
			firstLineExceedsLimit: false,
			maxLines,
			maxBytes,
		};
	}

	const outputLinesArr: string[] = [];
	let outputBytesCount = 0;
	let truncatedBy: "lines" | "bytes" = "lines";
	let lastLinePartial = false;

	for (
		let i = lines.length - 1;
		i >= 0 && outputLinesArr.length < maxLines;
		i--
	) {
		const lineBytes =
			Buffer.byteLength(lines[i], "utf-8") +
			(outputLinesArr.length > 0 ? 1 : 0);
		if (outputBytesCount + lineBytes > maxBytes) {
			truncatedBy = "bytes";
			if (outputLinesArr.length === 0) {
				const truncatedLine = truncateStringToBytesFromEnd(lines[i], maxBytes);
				outputLinesArr.unshift(truncatedLine);
				outputBytesCount = Buffer.byteLength(truncatedLine, "utf-8");
				lastLinePartial = true;
			}
			break;
		}
		outputLinesArr.unshift(lines[i]);
		outputBytesCount += lineBytes;
	}

	if (outputLinesArr.length >= maxLines && outputBytesCount <= maxBytes) {
		truncatedBy = "lines";
	}

	const outputContent = outputLinesArr.join("\n");
	return {
		content: outputContent,
		truncated: true,
		truncatedBy,
		totalLines,
		totalBytes,
		outputLines: outputLinesArr.length,
		outputBytes: Buffer.byteLength(outputContent, "utf-8"),
		lastLinePartial,
		firstLineExceedsLimit: false,
		maxLines,
		maxBytes,
	};
}

function truncateStringToBytesFromEnd(str: string, maxBytes: number): string {
	const buf = Buffer.from(str, "utf-8");
	if (buf.length <= maxBytes) return str;
	let start = buf.length - maxBytes;
	while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
	return buf.slice(start).toString("utf-8");
}

// ── Line truncation ───────────────────────────────────────────────────────────

export function truncateLine(
	line: string,
	maxChars: number = GREP_MAX_LINE_LENGTH,
): { text: string; wasTruncated: boolean } {
	if (line.length <= maxChars) return { text: line, wasTruncated: false };
	return {
		text: `${line.slice(0, maxChars)}... [truncated]`,
		wasTruncated: true,
	};
}

// ── OutputAccumulator ─────────────────────────────────────────────────────────

function defaultTempFilePath(prefix: string): string {
	const id = randomBytes(8).toString("hex");
	return join(tmpdir(), `${prefix}-${id}.log`);
}

/**
 * Incrementally tracks streaming output with bounded memory.
 *
 * Appends decode chunks with a streaming UTF-8 decoder, keeps only a decoded
 * tail for display snapshots, and opens a temp file when the full output needs
 * to be preserved.
 */
export class OutputAccumulator {
	private readonly maxLines: number;
	private readonly maxBytes: number;
	private readonly maxRollingBytes: number;
	private readonly tempFilePrefix: string;
	private readonly decoder = new TextDecoder();

	private rawChunks: Buffer[] = [];
	private tailText = "";
	private tailBytes = 0;
	private tailStartsAtLineBoundary = true;
	private totalRawBytes = 0;
	private totalDecodedBytes = 0;
	private completedLines = 0;
	private totalLines = 0;
	private currentLineBytes = 0;
	private hasOpenLine = false;
	private finished = false;

	private tempFilePath: string | undefined;
	private tempFileStream: WriteStream | undefined;
	private captureError: Error | undefined;
	private readonly budget: ResourceBudget;
	private readonly maxFileBytes: number;
	private reservedBytes = 0;
	private sources: Readable[] = [];
	private blockedStreams = new Set<WriteStream>();

	setSourceStreams(...sources: Array<Readable | null | undefined>): void {
		this.sources = sources.filter(
			(source): source is Readable => source != null,
		);
	}

	/** Coordinate all capture sinks before resuming shared stdout/stderr. */
	pauseSourcesUntilDrain(stream: WriteStream): void {
		if (this.blockedStreams.has(stream)) return;
		this.blockedStreams.add(stream);
		for (const source of this.sources) source.pause();
		const resume = () => {
			stream.off("drain", resume);
			stream.off("error", resume);
			stream.off("close", resume);
			this.blockedStreams.delete(stream);
			if (!this.blockedStreams.size)
				for (const source of this.sources) source.resume();
		};
		stream.once("drain", resume);
		stream.once("error", resume);
		stream.once("close", resume);
	}

	constructor(options: OutputAccumulatorOptions = {}) {
		this.budget = options.budget ?? captureBudget;
		this.maxFileBytes = options.maxFileBytes ?? MAX_CAPTURE_FILE_BYTES;
		if (!Number.isSafeInteger(this.maxFileBytes) || this.maxFileBytes < 1)
			throw new Error("Invalid capture file limit");
		this.maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
		this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
		if (
			!Number.isSafeInteger(this.maxLines) ||
			this.maxLines < 1 ||
			!Number.isSafeInteger(this.maxBytes) ||
			this.maxBytes < 1
		)
			throw new Error("Output limits must be positive safe integers");
		this.maxRollingBytes = Math.max(this.maxBytes * 2, 1);
		this.tempFilePrefix = options.tempFilePrefix ?? "logician-bash";
	}

	append(data: Buffer): void {
		if (this.finished) {
			throw new Error("Cannot append to a finished output accumulator");
		}
		this.totalRawBytes += data.length;
		// Decode in bounded slices even when a caller supplies a giant chunk.
		for (let offset = 0; offset < data.length; offset += 64 * 1024) {
			this.appendDecodedText(
				this.decoder.decode(data.subarray(offset, offset + 64 * 1024), {
					stream: true,
				}),
			);
		}
		if (this.tempFileStream || this.shouldUseTempFile()) {
			this.ensureTempFile();
			this.writeCapture(data);
		} else if (data.length > 0) {
			this.rawChunks.push(Buffer.from(data));
		}
	}

	finish(): void {
		if (this.finished) return;
		this.finished = true;
		this.appendDecodedText(this.decoder.decode());
		if (this.shouldUseTempFile()) this.ensureTempFile();
	}

	snapshot(options: { persistIfTruncated?: boolean } = {}): OutputSnapshot {
		const tailTruncation = truncateTail(this.getSnapshotText(), {
			maxLines: this.maxLines,
			maxBytes: this.maxBytes,
		});
		const truncated =
			this.totalLines > this.maxLines || this.totalDecodedBytes > this.maxBytes;
		const truncatedBy = truncated
			? (tailTruncation.truncatedBy ??
				(this.totalDecodedBytes > this.maxBytes ? "bytes" : "lines"))
			: null;
		const truncation: TruncationResult = {
			...tailTruncation,
			truncated,
			truncatedBy,
			totalLines: this.totalLines,
			totalBytes: this.totalDecodedBytes,
			maxLines: this.maxLines,
			maxBytes: this.maxBytes,
		};

		if (options.persistIfTruncated && truncation.truncated) {
			this.ensureTempFile();
		}

		return {
			content: truncation.content,
			truncation,
			fullOutputPath: this.tempFilePath,
		};
	}

	async closeTempFile(): Promise<void> {
		if (this.captureError) throw this.captureError;
		if (!this.tempFileStream) return;
		const stream = this.tempFileStream;
		this.tempFileStream = undefined;
		await new Promise<void>((resolve, reject) => {
			const onError = (error: Error) => {
				stream.off("finish", onFinish);
				reject(error);
			};
			const onFinish = () => {
				stream.off("error", onError);
				resolve();
			};
			stream.once("error", onError);
			stream.once("finish", onFinish);
			stream.end();
		});
	}
	getLastLineBytes(): number {
		return this.currentLineBytes;
	}

	/**
	 * The full captured text (decoded UTF-8), or undefined when nothing was
	 * captured or the input exceeds MAX_FULL_TEXT_BYTES. Large captures remain
	 * available on disk. Call after finish() and closeTempFile().
	 */
	async getFullText(): Promise<string | undefined> {
		if (this.captureError) return undefined;
		if (this.totalRawBytes > MAX_FULL_TEXT_BYTES) return undefined;
		if (this.totalRawBytes === 0 && this.totalDecodedBytes === 0) {
			return this.tailText || undefined;
		}
		if (this.tempFilePath) {
			const file = await open(this.tempFilePath, "r").catch(() => null);
			if (!file) return undefined;
			try {
				if ((await file.stat()).size > MAX_FULL_TEXT_BYTES) return undefined;
				// A bounded read also protects against a capture growing after stat.
				const buffer = Buffer.alloc(MAX_FULL_TEXT_BYTES + 1);
				let length = 0;
				while (length < buffer.length) {
					const { bytesRead } = await file.read(
						buffer,
						length,
						buffer.length - length,
					);
					if (bytesRead === 0) break;
					length += bytesRead;
				}
				return length > MAX_FULL_TEXT_BYTES
					? undefined
					: new TextDecoder().decode(buffer.subarray(0, length));
			} finally {
				await file.close();
			}
		}
		return this.tailText || undefined;
	}

	/**
	 * Replace the captured content with new text, discarding the original
	 * capture (in-memory chunks and temp file) and recomputing the
	 * line/byte accounting so snapshots reflect the replacement. The
	 * caller is responsible for persisting the original output first.
	 */
	replaceContent(text: string): void {
		this.rawChunks = [Buffer.from(text, "utf-8")];
		if (this.tempFileStream) {
			const stream = this.tempFileStream;
			this.tempFileStream = undefined;
			stream.end();
		}
		if (this.tempFilePath) {
			const path = this.tempFilePath;
			const bytes = this.reservedBytes;
			void unlink(path)
				.then(() => this.budget.release(bytes, 1))
				.catch(() => {});
			this.reservedBytes = 0;
			this.tempFilePath = undefined;
		}
		const bytes = byteLength(text);
		this.tailText = text;
		this.tailBytes = bytes;
		this.totalRawBytes = bytes;
		this.totalDecodedBytes = bytes;
		this.tailStartsAtLineBoundary = true;
		let newlines = 0;
		let lastNewline = -1;
		for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
			newlines++;
			lastNewline = i;
		}
		if (newlines === 0) {
			this.completedLines = 0;
			this.currentLineBytes = bytes;
			this.hasOpenLine = text.length > 0;
		} else {
			this.completedLines = newlines;
			const tail = text.slice(lastNewline + 1);
			this.currentLineBytes = byteLength(tail);
			this.hasOpenLine = tail.length > 0;
		}
		this.totalLines = this.completedLines + (this.hasOpenLine ? 1 : 0);
	}

	private appendDecodedText(text: string): void {
		if (text.length === 0) return;
		const bytes = byteLength(text);
		this.totalDecodedBytes += bytes;
		this.tailText += text;
		this.tailBytes += bytes;
		if (this.tailBytes > this.maxRollingBytes * 2) {
			this.trimTail();
		}

		let newlines = 0;
		let lastNewline = -1;
		for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
			newlines++;
			lastNewline = i;
		}
		if (newlines === 0) {
			this.currentLineBytes += bytes;
			this.hasOpenLine = true;
		} else {
			this.completedLines += newlines;
			const tail = text.slice(lastNewline + 1);
			this.currentLineBytes = byteLength(tail);
			this.hasOpenLine = tail.length > 0;
		}
		this.totalLines = this.completedLines + (this.hasOpenLine ? 1 : 0);
	}

	private trimTail(): void {
		const buffer = Buffer.from(this.tailText, "utf-8");
		if (buffer.length <= this.maxRollingBytes) {
			this.tailBytes = buffer.length;
			return;
		}
		let start = buffer.length - this.maxRollingBytes;
		while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) {
			start++;
		}
		this.tailStartsAtLineBoundary =
			start === 0 ? this.tailStartsAtLineBoundary : buffer[start - 1] === 0x0a;
		this.tailText = buffer.subarray(start).toString("utf-8");
		this.tailBytes = byteLength(this.tailText);
	}

	private getSnapshotText(): string {
		if (this.tailStartsAtLineBoundary) return this.tailText;
		const firstNewline = this.tailText.indexOf("\n");
		return firstNewline === -1
			? this.tailText
			: this.tailText.slice(firstNewline + 1);
	}

	private shouldUseTempFile(): boolean {
		return (
			this.totalRawBytes > this.maxBytes ||
			this.totalDecodedBytes > this.maxBytes ||
			this.totalLines > this.maxLines
		);
	}

	private ensureTempFile(): void {
		if (this.tempFilePath || this.captureError) return;
		try {
			this.budget.reserve(0, 1);
		} catch (error) {
			this.captureError =
				error instanceof Error ? error : new Error(String(error));
			return;
		}
		this.tempFilePath = defaultTempFilePath(this.tempFilePrefix);
		this.tempFileStream = createWriteStream(this.tempFilePath);
		this.tempFileStream.on("error", error => {
			this.captureError ??= error;
		});
		for (const chunk of this.rawChunks) {
			this.writeCapture(chunk);
		}
		this.rawChunks = [];
	}

	private writeCapture(data: Buffer): void {
		const stream = this.tempFileStream;
		if (!stream || this.captureError) return;
		if (stream.writableLength + data.length > MAX_PENDING_CAPTURE_BYTES) {
			this.captureError = new Error(
				`Output capture exceeded ${MAX_PENDING_CAPTURE_BYTES} pending bytes; full output is incomplete`,
			);
			stream.destroy();
			return;
		}
		try {
			if (data.length > this.maxFileBytes - this.reservedBytes)
				throw new Error(
					`Capture file quota exceeded (${this.maxFileBytes} bytes); full output is incomplete`,
				);
			this.budget.reserve(data.length);
			this.reservedBytes += data.length;
			if (!stream.write(data)) this.pauseSourcesUntilDrain(stream);
		} catch (error) {
			this.captureError =
				error instanceof Error ? error : new Error(String(error));
			stream.destroy();
		}
	}

	/** Release storage only after a verified artifact copy replaces this path. */
	async removeTempFile(
		options: { allowIncomplete?: boolean } = {},
	): Promise<void> {
		const stream = this.tempFileStream;
		try {
			await this.closeTempFile();
		} catch (error) {
			if (!options.allowIncomplete) throw error;
		}
		if (stream && !stream.closed) {
			stream.destroy();
			await new Promise<void>(resolve => stream.once("close", resolve));
		}
		if (!this.tempFilePath) return;
		await unlink(this.tempFilePath).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		});
		this.budget.release(this.reservedBytes, 1);
		this.reservedBytes = 0;
		this.tempFilePath = undefined;
	}
}

// ── Update throttling ─────────────────────────────────────────────────────────
// Throttle TUI streaming updates so a chatty process (verbose build, tight
// output loop) can't flood the UI with a render/reconcile pass per chunk.

const UPDATE_THROTTLE_MS = 100;

export function makeUpdateThrottler(): (callback: () => void) => void {
	let lastUpdate = 0;

	return function throttledUpdate(callback: () => void) {
		const now = Date.now();
		if (now - lastUpdate < UPDATE_THROTTLE_MS) {
			// Debounce: skip this update
			return;
		}
		lastUpdate = now;
		callback();
	};
}

// ── Binary sanitization ───────────────────────────────────────────────────────

/**
 * Format a consistent "truncated, here's how to get more" notice. Centralizes
 * the phrasing so every tool's truncation notice reads the same way and
 * always tells the model a concrete next step instead of just stating a size.
 */
export function formatTruncationNotice(hint: string): string {
	return `\n... [truncated — ${hint}]`;
}

/** Remove non-printable binary characters. Keeps tab, LF, CR. */
export function sanitizeBinaryOutput(str: string): string {
	return Array.from(str)
		.filter(char => {
			const code = char.codePointAt(0);
			if (code === undefined) return false;
			if (code === 0x09 || code === 0x0a || code === 0x0d) return true;
			if (code <= 0x1f) return false;
			if (code >= 0xfff9 && code <= 0xfffb) return false;
			return true;
		})
		.join("");
}
