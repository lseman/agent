/** Read one matching response without waiting for a long-lived SSE stream to close. */
export async function readRpcResponse(
	response: Response,
	id: number,
	signal: AbortSignal,
): Promise<Record<string, unknown>> {
	if (!response.headers.get("Content-Type")?.includes("text/event-stream")) {
		const value: unknown = await response.json();
		if (!isEnvelope(value, id))
			throw new Error(`MCP response did not match request ${id}`);
		return value;
	}
	if (!response.body) throw new Error("MCP SSE response has no body");
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	const onAbort = () => {
		void reader.cancel(signal.reason).catch(() => {});
	};
	signal.addEventListener("abort", onAbort, { once: true });
	let buffer = "";
	let data: string[] = [];
	let eventLength = 0;
	const dispatch = (): Record<string, unknown> | undefined => {
		const payload = data.join("\n");
		data = [];
		eventLength = 0;
		if (!payload || payload === "[DONE]") return undefined;
		const value: unknown = JSON.parse(payload);
		return isEnvelope(value, id) ? value : undefined;
	};
	const consume = (eof = false): Record<string, unknown> | undefined => {
		while (buffer.length) {
			const at = buffer.search(/[\r\n]/);
			if (at < 0 || (!eof && at === buffer.length - 1 && buffer[at] === "\r"))
				break;
			const line = buffer.slice(0, at);
			const width = buffer[at] === "\r" && buffer[at + 1] === "\n" ? 2 : 1;
			buffer = buffer.slice(at + width);
			if (!line) {
				const result = dispatch();
				if (result) return result;
				continue;
			}
			if (line.startsWith("data:")) {
				const value = line.slice(5).replace(/^ /, "");
				data.push(value);
				eventLength += value.length;
				if (eventLength > 8 * 1024 * 1024)
					throw new Error("MCP SSE event exceeded the 8 MiB limit");
			}
		}
		if (buffer.length + eventLength > 8 * 1024 * 1024)
			throw new Error("MCP SSE event exceeded the 8 MiB limit");
		if (eof) {
			if (buffer.startsWith("data:"))
				data.push(buffer.slice(5).replace(/^ /, ""));
			return dispatch();
		}
		return undefined;
	};
	try {
		while (true) {
			signal.throwIfAborted();
			const { value, done } = await reader.read();
			signal.throwIfAborted();
			buffer += decoder.decode(value, { stream: !done });
			const envelope = consume(done);
			if (envelope) return envelope;
			if (done)
				throw new Error(
					`MCP SSE stream ended without a response to request ${id}`,
				);
		}
	} finally {
		signal.removeEventListener("abort", onAbort);
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

function isEnvelope(
	value: unknown,
	id: number,
): value is Record<string, unknown> {
	return (
		!!value &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		(value as Record<string, unknown>).id === id &&
		(Object.hasOwn(value, "result") || Object.hasOwn(value, "error"))
	);
}
