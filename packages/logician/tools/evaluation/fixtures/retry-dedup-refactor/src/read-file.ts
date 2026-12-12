import type { RetryOptions } from "./retry.ts";

/**
 * Read a file with retries for transient IO errors.
 * NOTE: this module carries yet another copy of the retry loop, and it
 * drifted: it swallows non-retryable errors instead of throwing them.
 */
export async function readFileWithRetry(
	read: () => Promise<string>,
	options: RetryOptions = {},
): Promise<string> {
	const { attempts = 3, baseDelayMs = 10 } = options;
	const isRetryable =
		options.isRetryable ?? ((error: unknown) => error instanceof Error);
	let lastError: unknown;
	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			return await read();
		} catch (error) {
			lastError = error;
			if (!isRetryable(error)) return "";
			if (attempt === attempts) break;
			await new Promise(resolve =>
				setTimeout(resolve, baseDelayMs * 2 ** (attempt - 1)),
			);
		}
	}
	throw lastError;
}
