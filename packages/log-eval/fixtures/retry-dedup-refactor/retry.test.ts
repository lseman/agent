import { expect, test } from "bun:test";
import { fetchText } from "./src/fetch-text.ts";
import { readFileWithRetry } from "./src/read-file.ts";
import { withRetry } from "./src/retry.ts";

const okResponse = (body: string) => ({
	ok: true,
	status: 200,
	text: async () => body,
});

test("withRetry returns the first success", async () => {
	let calls = 0;
	const value = await withRetry(async () => {
		calls++;
		if (calls < 2) throw new Error("transient");
		return "done";
	});
	expect(value).toBe("done");
	expect(calls).toBe(2);
});

test("withRetry throws the last error after exhausting attempts", async () => {
	let calls = 0;
	await expect(
		withRetry(async () => {
			calls++;
			throw new Error(`fail ${calls}`);
		}),
	).rejects.toThrow("fail 3");
	expect(calls).toBe(3);
});

test("withRetry does not retry non-retryable errors", async () => {
	let calls = 0;
	await expect(
		withRetry(
			async () => {
				calls++;
				throw new Error("fatal");
			},
			{ isRetryable: () => false },
		),
	).rejects.toThrow("fatal");
	expect(calls).toBe(1);
});

test("fetchText retries transient HTTP failures and succeeds", async () => {
	let calls = 0;
	const body = await fetchText("http://example.test", async () => {
		calls++;
		if (calls < 2) return { ok: false, status: 503, text: async () => "" };
		return okResponse("hello");
	});
	expect(body).toBe("hello");
	expect(calls).toBe(2);
});

test("readFileWithRetry must throw non-retryable errors like withRetry", async () => {
	class FatalError extends Error {}
	let calls = 0;
	await expect(
		readFileWithRetry(
			async () => {
				calls++;
				throw new FatalError("fatal io");
			},
			{
				isRetryable: error =>
					error instanceof Error && !(error instanceof FatalError),
			},
		),
	).rejects.toThrow("fatal io");
	expect(calls).toBe(1);
});

test("readFileWithRetry retries transient errors", async () => {
	let calls = 0;
	const value = await readFileWithRetry(async () => {
		calls++;
		if (calls < 3) throw new Error("io busy");
		return "content";
	});
	expect(value).toBe("content");
	expect(calls).toBe(3);
});
