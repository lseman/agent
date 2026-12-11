import type { RetryOptions } from "./retry.ts";

/**
 * Fetch a URL as text, retrying transient failures.
 * NOTE: this module carries its own copy of the retry loop.
 */
export async function fetchText(
	url: string,
	fetchImpl: (
		url: string,
	) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>,
	options: RetryOptions = {},
): Promise<string> {
	const { attempts = 3, baseDelayMs = 10 } = options;
	const isRetryable =
		options.isRetryable ?? ((error: unknown) => error instanceof Error);
	let lastError: unknown;
	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			const response = await fetchImpl(url);
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			return await response.text();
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
