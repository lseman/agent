import {
	BackendError,
	classifyHttpError,
	classifyNetworkError,
} from "./backend-errors.ts";
import { readProviderErrorBody } from "./response-body.ts";

export { isAutomaticModel } from "../configuration/models.ts";

/**
 * Whether a provider error is a missing-model refusal rather than another 400.
 * Only the structured error code decides; a malformed body is not a miss.
 *
 * isModelNotFound(404, '{"error":{"code":"model_not_found"}}') // true
 */
export function isModelNotFound(status: number, body: string): boolean {
	if (status !== 400 && status !== 404) return false;
	try {
		return JSON.parse(body)?.error?.code === "model_not_found";
	} catch {
		return false;
	}
}

/** Resolve a single served model; never guess among multiple advertised models. */
export async function discoverServedModel(
	baseUrl: string,
	options: {
		headers?: Record<string, string> | undefined;
		signal?: AbortSignal | undefined;
		timeoutMs?: number | undefined;
	} = {},
): Promise<string> {
	const root = baseUrl.replace(/\/+$/, "");
	const url = `${root}${root.endsWith("/v1") ? "" : "/v1"}/models`;
	const deadline = AbortSignal.timeout(
		options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 5000,
	);
	const signal = options.signal
		? AbortSignal.any([options.signal, deadline])
		: deadline;
	try {
		signal.throwIfAborted();
		const response = await fetch(url, {
			...(options.headers && { headers: options.headers }),
			signal,
		});
		if (!response.ok)
			throw classifyHttpError(
				response.status,
				await readProviderErrorBody(response, 5000, signal),
				response.headers.get("retry-after"),
			);
		let payload: unknown;
		try {
			payload = await response.json();
		} catch (error) {
			signal.throwIfAborted();
			throw new BackendError({
				category: "client",
				message: `Model discovery at ${url} returned invalid JSON: ${String(error)}`,
			});
		}
		signal.throwIfAborted();
		const data =
			payload && typeof payload === "object" && "data" in payload
				? payload.data
				: undefined;
		const ids = Array.isArray(data)
			? [
					...new Set(
						data.flatMap(item =>
							item && typeof item.id === "string" && item.id.trim()
								? [item.id.trim()]
								: [],
						),
					),
				]
			: [];
		if (ids.length !== 1)
			throw new BackendError({
				category: "client",
				message:
					ids.length === 0
						? `No served model was advertised at ${url}. Load a model on the server or configure an explicit model identifier.`
						: `Multiple models advertised at ${url}: ${ids.join(", ")}. Configure an explicit model identifier for this endpoint.`,
			});
		return ids[0] ?? "";
	} catch (error) {
		if (options.signal?.aborted) throw options.signal.reason;
		if (error instanceof BackendError) throw error;
		if (deadline.aborted)
			throw new BackendError({
				category: "transient",
				message: `Model discovery timed out at ${url}`,
			});
		throw classifyNetworkError(
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}
