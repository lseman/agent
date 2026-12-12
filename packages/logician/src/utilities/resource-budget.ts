/** Resource owners reserve before creating files or queuing bytes. */
export class ResourceBudget {
	private bytes = 0;
	private entries = 0;

	constructor(
		readonly maxBytes: number,
		readonly maxEntries: number,
	) {
		for (const limit of [maxBytes, maxEntries]) {
			if (!Number.isSafeInteger(limit) || limit < 1)
				throw new Error("Resource limits must be positive safe integers");
		}
	}

	reserve(bytes: number, entries = 0): void {
		if (
			!Number.isSafeInteger(bytes) ||
			bytes < 0 ||
			!Number.isSafeInteger(entries) ||
			entries < 0
		)
			throw new Error("Invalid resource reservation");
		if (
			bytes > this.maxBytes - this.bytes ||
			entries > this.maxEntries - this.entries
		)
			throw new Error(
				`Resource quota exceeded (${this.bytes}/${this.maxBytes} bytes, ${this.entries}/${this.maxEntries} files)`,
			);
		this.bytes += bytes;
		this.entries += entries;
	}

	release(bytes: number, entries = 0): void {
		if (
			!Number.isSafeInteger(bytes) ||
			bytes < 0 ||
			bytes > this.bytes ||
			!Number.isSafeInteger(entries) ||
			entries < 0 ||
			entries > this.entries
		)
			throw new Error("Invalid resource release");
		this.bytes -= bytes;
		this.entries -= entries;
	}

	get usage() {
		return {
			bytes: this.bytes,
			entries: this.entries,
			maxBytes: this.maxBytes,
			maxEntries: this.maxEntries,
		};
	}
}

/** Process-owned output files; retained paths stay charged until explicitly removed. */
export const captureBudget = new ResourceBudget(256 * 1024 * 1024, 4096);
export const MAX_CAPTURE_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_BACKGROUND_TASKS = 16;
export const MAX_COMPLETED_TASKS = 64;
export const MAX_PERSISTENT_TERMINALS = 16;
export const backgroundSlotBudget = new ResourceBudget(1, 64);
export const terminalSlotBudget = new ResourceBudget(1, 64);
