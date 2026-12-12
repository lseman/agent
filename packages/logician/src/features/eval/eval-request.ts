export const EVAL_TIMEOUT_MIN_MS = 100;
export const EVAL_TIMEOUT_MAX_MS = 2_147_483_647;

export interface EvaluationRequest {
	language: "python" | "js";
	code: string;
	timeoutMs: number;
	reset: boolean;
}

/** Validate before execution; callers choose whether state reset is permitted. */
export function parseEvaluationRequest(
	input: unknown,
	options: { defaultTimeoutMs: number; allowReset?: boolean },
): { ok: true; value: EvaluationRequest } | { ok: false; error: string } {
	const invalid = (error: string): { ok: false; error: string } => ({
		ok: false,
		error,
	});
	if (!input || typeof input !== "object" || Array.isArray(input))
		return invalid("evaluation must be an object.");
	const args = input as Record<string, unknown>;
	const allowed = [
		"language",
		"code",
		"timeout_ms",
		...(options.allowReset ? ["reset"] : []),
	];
	if (Object.keys(args).some(key => !allowed.includes(key)))
		return invalid(`accepts only ${allowed.join(", ")}.`);
	if (args.language !== "python" && args.language !== "js")
		return invalid("language must be python or js.");
	if (typeof args.code !== "string" || !args.code.trim())
		return invalid("code must be a non-empty string.");
	if (
		args.timeout_ms !== undefined &&
		(!Number.isSafeInteger(args.timeout_ms) ||
			(args.timeout_ms as number) < EVAL_TIMEOUT_MIN_MS ||
			(args.timeout_ms as number) > EVAL_TIMEOUT_MAX_MS)
	)
		return invalid(
			`timeout_ms must be an integer from ${EVAL_TIMEOUT_MIN_MS} to ${EVAL_TIMEOUT_MAX_MS}.`,
		);
	if (args.reset !== undefined && typeof args.reset !== "boolean")
		return invalid("reset must be a boolean.");
	return {
		ok: true,
		value: {
			language: args.language,
			code: args.code,
			timeoutMs:
				(args.timeout_ms as number | undefined) ?? options.defaultTimeoutMs,
			reset: args.reset === true,
		},
	};
}
