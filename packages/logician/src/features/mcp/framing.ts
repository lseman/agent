import type { McpRequest as JsonRpcRequest } from "./protocol.ts";

export function encodeMcpMessage(message: JsonRpcRequest): Buffer {
	// MCP stdio uses one JSON-RPC message per line. Content-Length framing is
	// the old LSP convention and current SDK servers (including Context Mode)
	// wait forever for a JSON line when they receive it.
	return Buffer.from(`${JSON.stringify(message)}\n`, "utf8");
}

export function tryDecodeMcpMessage(
	buffer: Buffer,
): { message: Record<string, unknown>; rest: Buffer } | null {
	const marker = buffer.indexOf("\r\n\r\n");
	const newline = buffer.indexOf("\n");
	if (marker < 0 || (newline >= 0 && newline < marker)) {
		if (newline < 0) return null;
		const line = buffer.slice(0, newline).toString("utf8").trim();
		const rest = buffer.slice(newline + 1);
		if (!line) return { message: {}, rest };
		return {
			message: JSON.parse(line) as Record<string, unknown>,
			rest,
		};
	}
	const header = buffer.slice(0, marker).toString("utf8");
	const lengthMatch = header.match(/Content-Length:\s*(\d+)/i);
	if (!lengthMatch) {
		throw new Error("Malformed MCP message header");
	}
	const length = Number(lengthMatch[1]);
	const bodyStart = marker + 4;
	const bodyEnd = bodyStart + length;
	if (buffer.length < bodyEnd) return null;
	const body = buffer.slice(bodyStart, bodyEnd).toString("utf8");
	return {
		message: JSON.parse(body) as Record<string, unknown>,
		rest: buffer.slice(bodyEnd),
	};
}
