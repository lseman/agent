export interface RetryOptions {
	attempts?: number;
	baseDelayMs?: number;
	isRetryable?: (error: unknown) => boolean;
}

const DEFAULTS = { attempts: 3, baseDelayMs: 10 };

/**
 * Run `task`, retrying retryable failures with exponential backoff.
 * The last error is thrown when all attempts fail.
 */
export async function withRetry<T>(
	task: () => Promise<T>,
	options: RetryOptions = {},
): Promise<T> {
	const { attempts = DEFAULTS.attempts, baseDelayMs = DEFAULTS.baseDelayMs } =
		options;
	const isRetryable = options.isRetryable ?? (() => true);
	let lastError: unknown;
	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			return await task();
		} catch (error) {
			lastError = error;
			if (!isRetryable(error) || attempt === attempts) break;
			await new Promise(resolve =>
				setTimeout(resolve, baseDelayMs * 2 ** (attempt - 1)),
			);
		}
	}
	throw lastError;
}
