// ── Typed backend errors ───────────────────────────────────────────────────
// The backend classifies provider/network failures at the boundary so the loop
// can branch on a category instead of re-sniffing error message strings. The
// loop keeps a string-matching fallback for errors thrown outside the backend.

export type BackendErrorCategory =
	// Prompt exceeds the model's context window. Recover by compacting, not by
	// retrying the same request.
	| "context_full"
	// Provider rate limit (HTTP 429). Retryable with backoff.
	| "rate_limit"
	// Transient server / network failure (HTTP 5xx, connection errors).
	// Retryable with backoff.
	| "transient"
	// Client error (HTTP 4xx other than 429): malformed request. Not retryable.
	| "client"
	// A tool call already stored in history has arguments the provider can't
	// parse as JSON. Retrying resends the identical unparseable history and
	// fails identically every time; compaction doesn't help either since it
	// never inspects/repairs individual tool_calls. Not retryable.
	| "poisoned_history"
	// Anything the backend couldn't classify.
	| "unknown";

export class BackendError extends Error {
	readonly category: BackendErrorCategory;
	readonly status?: number | undefined;
	/** Whether retrying the same request could succeed (rate_limit / transient). */
	readonly retryable: boolean;
	/** Provider-requested retry delay (Retry-After header), when present. */
	readonly retryAfterMs?: number | undefined;

	constructor(opts: {
		category: BackendErrorCategory;
		message: string;
		status?: number | undefined;
		retryAfterMs?: number | undefined;
	}) {
		super(opts.message);
		this.name = "BackendError";
		this.category = opts.category;
		this.status = opts.status;
		this.retryAfterMs = opts.retryAfterMs;
		this.retryable =
			opts.category === "rate_limit" || opts.category === "transient";
	}
}

// Classify an HTTP error response by status + body. Context-full is detected
// from the body text since providers signal it inconsistently (400 or 413 with
// a "context"/"too long"/"tokens" message).
export function classifyHttpError(
	status: number,
	body: string,
	retryAfterHeader?: string | null,
): BackendError {
	const message = `LLM request failed: ${status} ${body}`;
	// These statuses describe recovery independently of incidental body wording.
	if (status === 401 || status === 403)
		return new BackendError({ category: "client", message, status });
	if (status === 429)
		return new BackendError({
			category: "rate_limit",
			message,
			status,
			retryAfterMs: parseRetryAfter(retryAfterHeader),
		});
	const category = classifyProviderErrorMessage(body);
	if (category) return new BackendError({ category, message, status });
	if (status >= 500) {
		return new BackendError({ category: "transient", message, status });
	}
	if (status >= 400) {
		return new BackendError({ category: "client", message, status });
	}
	return new BackendError({ category: "unknown", message, status });
}

// Parse a Retry-After header: either delay-seconds or an HTTP date. Returns
// milliseconds, clamped to [0, 5 min]; undefined when absent/unparseable.
function parseRetryAfter(header?: string | null): number | undefined {
	if (!header) return undefined;
	const trimmed = header.trim();
	const seconds = Number(trimmed);
	let ms: number;
	if (Number.isFinite(seconds)) {
		ms = seconds * 1000;
	} else {
		const date = Date.parse(trimmed);
		if (Number.isNaN(date)) return undefined;
		ms = date - Date.now();
	}
	return Math.min(Math.max(ms, 0), 5 * 60_000);
}

// Classify a thrown network/fetch error (no HTTP response). Connection-level
// failures are transient; an abort is rethrown unchanged by the caller.
export function classifyNetworkError(error: Error): BackendError {
	const msg = `${error.name || ""} ${error.message || ""}`.toLowerCase();
	const transient = [
		"econnrefused",
		"econnreset",
		"etimedout",
		"eai-again",
		"socket hang up",
		"connection refused",
		"connection reset",
		"connection timeout",
		"timed out",
		"network error",
		"fetch failed",
	].some(p => msg.includes(p));
	return new BackendError({
		category: transient ? "transient" : "unknown",
		message: error.message,
	});
}

/** Message evidence shared by typed HTTP classification and legacy host errors. */
export function classifyProviderErrorMessage(
	body: string,
): "poisoned_history" | "context_full" | undefined {
	const lower = body.toLowerCase();
	// "Failed to parse tool call arguments as JSON" means a previously-stored
	// assistant message has a tool_call whose arguments are malformed (usually
	// truncated by the output token limit before it was saved). Resending the
	// same history always fails the same way — this must not be treated as
	// transient/retryable.
	const looksPoisonedHistory = [
		"failed to parse tool call arguments",
		"failed to parse tool calls",
		"invalid tool call arguments",
	].some(p => lower.includes(p));
	if (looksPoisonedHistory) {
		return "poisoned_history";
	}
	// "Assistant message must contain either 'content' or 'tool_calls'" is
	// NOT a context-full error — it means a previously-stored assistant message
	// is malformed (empty content, no tool_calls).  Compaction won't fix it;
	// the same bad message would be resent.  Classify as client so the loop
	// can recover by compacting (which drops the bad message) or aborting.
	const normalized = lower.replace(/[_-]/g, " ");
	const looksContextFull =
		/\b(?:context|prompt|input|n ctx)\b.{0,100}\b(?:exceed\w*|too long|too large|overflow|full|limit reached)\b/.test(
			normalized,
		) ||
		/\b(?:exceed\w*|maximum)\b.{0,100}\bcontext\b/.test(normalized) ||
		/\b(?:too many tokens|reduce the length)\b/.test(normalized);
	if (looksContextFull) {
		return "context_full";
	}
	return undefined;
}
