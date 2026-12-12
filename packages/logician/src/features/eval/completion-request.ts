export interface CompletionConfig {
	baseUrl?: string | undefined;
	model?: string | undefined;
	chatTemplate?: string | null | undefined;
}

export interface CompletionRequest {
	prompt: string;
	model?: string;
	temperature?: number;
	max_tokens?: number;
	schema?: Record<string, unknown>;
}

/** Validate completion admission before generating code or entering a kernel. */
export function parseCompletionRequest(
	input: unknown,
): { ok: true; value: CompletionRequest } | { ok: false; error: string } {
	const invalid = (error: string) => ({ ok: false as const, error });
	if (!input || typeof input !== "object" || Array.isArray(input))
		return invalid("arguments must be an object");
	const args = input as Record<string, unknown>;
	if (
		Object.keys(args).some(
			key =>
				!["prompt", "model", "temperature", "max_tokens", "schema"].includes(
					key,
				),
		)
	)
		return invalid("unknown completion argument");
	if (typeof args.prompt !== "string" || !args.prompt.trim())
		return invalid("prompt must be a non-empty string");
	if (
		args.model !== undefined &&
		(typeof args.model !== "string" || !args.model.trim())
	)
		return invalid("model must be a non-empty string");
	if (
		args.temperature !== undefined &&
		(typeof args.temperature !== "number" ||
			!Number.isFinite(args.temperature) ||
			args.temperature < 0 ||
			args.temperature > 2)
	)
		return invalid("temperature must be a finite number from 0 to 2");
	if (
		args.max_tokens !== undefined &&
		(typeof args.max_tokens !== "number" ||
			!Number.isSafeInteger(args.max_tokens) ||
			args.max_tokens < 1)
	)
		return invalid("max_tokens must be a positive safe integer");
	if (
		args.schema !== undefined &&
		(!args.schema ||
			typeof args.schema !== "object" ||
			Array.isArray(args.schema))
	)
		return invalid("schema must be an object");
	return { ok: true, value: args as unknown as CompletionRequest };
}
