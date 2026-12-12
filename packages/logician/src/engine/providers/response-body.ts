import { BackendError } from "./backend-errors.ts";

/**
 * Resolves with `read`'s result, or rejects with a retryable timeout error if
 * the stream stays silent for `idleMs`. On timeout `onTimeout` runs so the
 * caller can release the reader (frees the underlying response body). The
 * timer is unref'd, so a leaked guard (e.g. a mid-stream callback throwing)
 * can never keep the process alive.
 */
export function readWithIdleTimeout<T>(
	read: Promise<T>,
	onTimeout: () => void,
	idleMs: number,
): Promise<T> {
	const pending = Promise.withResolvers<T>();
	const timer = setTimeout(() => {
		onTimeout();
		pending.reject(
			new BackendError({
				category: "transient",
				message: `No stream data from provider for ${Math.round(
					idleMs / 1000,
				)}s`,
			}),
		);
	}, idleMs);
	timer.unref?.();
	read.then(
		chunk => {
			clearTimeout(timer);
			pending.resolve(chunk);
		},
		error => {
			clearTimeout(timer);
			pending.reject(error);
		},
	);
	return pending.promise;
}

const MAX_ERROR_BODY_BYTES = 64 * 1024;

/** Capture bounded diagnostics while preserving HTTP classification on a stalled body. */
export async function readProviderErrorBody(
	response: Response,
	idleMs: number,
	signal?: AbortSignal,
): Promise<string> {
	signal?.throwIfAborted();
	if (!response.body) return "";
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let text = "";
	let bytes = 0;
	try {
		for (;;) {
			signal?.throwIfAborted();
			let timedOut = false;
			let chunk: Awaited<ReturnType<typeof reader.read>>;
			try {
				const reading = reader.read();
				chunk =
					idleMs > 0
						? await readWithIdleTimeout(
								reading,
								() => {
									timedOut = true;
									void reader
										.cancel("provider error body idle timeout")
										.catch(() => {});
								},
								idleMs,
							)
						: await reading;
			} catch (error) {
				if (!timedOut || signal?.aborted) throw error;
				return (
					text +
					decoder.decode() +
					"\n[Provider error body stopped after an idle timeout]"
				);
			}
			signal?.throwIfAborted();
			if (chunk.done) return text + decoder.decode();
			const captured = chunk.value.subarray(0, MAX_ERROR_BODY_BYTES - bytes);
			bytes += captured.byteLength;
			text += decoder.decode(captured, { stream: true });
			if (bytes >= MAX_ERROR_BODY_BYTES)
				return (
					text +
					decoder.decode() +
					`\n[Provider error body limited to ${MAX_ERROR_BODY_BYTES} bytes]`
				);
		}
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}
