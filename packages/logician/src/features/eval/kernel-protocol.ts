export const KERNEL_OUTPUT_LIMIT_BYTES = 262_144;
export const KERNEL_FRAME_LIMIT_BYTES = 2_097_152;

export interface KernelResponse {
	id: string;
	callId?: string;
	name?: string;
	args?: Record<string, unknown>;
	status: "success" | "error" | "timeout" | "tool_call";
	output?: string;
	error?: string;
	stderr?: string;
}

/** Bounded JSON-line framing; decode UTF-8 only after all frame bytes arrive. */
export class KernelFrameDecoder {
	private parts: Buffer[] = [];
	private bytes = 0;
	push(input: Buffer | string): KernelResponse[] {
		const data = typeof input === "string" ? Buffer.from(input) : input;
		const responses: KernelResponse[] = [];
		let start = 0;
		while (start < data.length) {
			const newline = data.indexOf(10, start);
			const end = newline === -1 ? data.length : newline;
			const part = data.subarray(start, end);
			if (this.bytes + part.length > KERNEL_FRAME_LIMIT_BYTES)
				throw new Error(
					`Kernel response exceeded ${KERNEL_FRAME_LIMIT_BYTES} bytes`,
				);
			if (part.length) {
				this.parts.push(part);
				this.bytes += part.length;
			}
			if (newline === -1) break;
			const response = this.finish();
			if (response) responses.push(response);
			start = newline + 1;
		}
		return responses;
	}
	finish(): KernelResponse | undefined {
		const text = Buffer.concat(this.parts, this.bytes).toString("utf8").trim();
		this.parts = [];
		this.bytes = 0;
		if (!text) return undefined;
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			throw new Error("Invalid kernel response JSON");
		}
		if (!value || typeof value !== "object")
			throw new Error("Invalid kernel response");
		const response = value as Partial<KernelResponse>;
		if (
			typeof response.id !== "string" ||
			!["success", "error", "timeout", "tool_call"].includes(
				response.status ?? "",
			) ||
			(response.output !== undefined && typeof response.output !== "string") ||
			(response.error !== undefined && typeof response.error !== "string") ||
			(response.stderr !== undefined && typeof response.stderr !== "string")
		)
			throw new Error("Invalid kernel response");
		if (
			response.status === "tool_call" &&
			(typeof response.callId !== "string" ||
				response.callId.length > 128 ||
				typeof response.name !== "string" ||
				response.name.length > 256 ||
				!response.args ||
				typeof response.args !== "object" ||
				Array.isArray(response.args))
		)
			throw new Error("Invalid kernel tool request");
		return response as KernelResponse;
	}
}

export const KERNEL_DIAGNOSTIC_LIMIT_BYTES = 65_536;

/** Raw stderr is kernel-level diagnostics, bounded independently of JSON frames. */
export class KernelDiagnostics {
	private tail = Buffer.alloc(0);
	private truncated = false;
	append(input: Buffer | string): void {
		const bytes = typeof input === "string" ? Buffer.from(input) : input;
		const retained = bytes.subarray(
			Math.max(0, bytes.length - KERNEL_DIAGNOSTIC_LIMIT_BYTES),
		);
		const combined = Buffer.concat([this.tail, retained]);
		if (
			bytes.length > retained.length ||
			combined.length > KERNEL_DIAGNOSTIC_LIMIT_BYTES
		)
			this.truncated = true;
		this.tail =
			combined.length > KERNEL_DIAGNOSTIC_LIMIT_BYTES
				? Buffer.from(combined.subarray(-KERNEL_DIAGNOSTIC_LIMIT_BYTES))
				: combined;
	}
	take(): string {
		const text = this.text();
		this.tail = Buffer.alloc(0);
		this.truncated = false;
		return text;
	}
	text(): string {
		return (
			(this.truncated ? "[earlier kernel stderr omitted]\n" : "") +
			this.tail.toString("utf8")
		);
	}
}
