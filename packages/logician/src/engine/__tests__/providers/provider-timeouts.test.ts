// Regression tests for the provider timeout guards (P0.3): a wedged local
// server (llama.cpp OOM, vLLM deadlock) must abort the turn with a retryable
// BackendError instead of hanging until a manual abort. Uses real local HTTP
// servers because the guards live in OpenAIBackend's fetch/stream layer.
//
// Timer note (ts-no-test-timers exception): the guards under test ARE real
// timers in production code; the tests await the guard's rejection (the real
// signal) rather than sleeping, and the wedged streams below stay open
// indefinitely via a pull source that never enqueues again — no test-side
// wall-clock waits.

import { test } from "bun:test";
import assert from "node:assert/strict";
import { BackendError, OpenAIBackend } from "../../providers/backend.ts";

function sseResponse(chunks: string[]): Response {
	const encoder = new TextEncoder();
	return new Response(
		new ReadableStream({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
				controller.close();
			},
		}),
		{ headers: { "Content-Type": "text/event-stream" } },
	);
}

// A stream that delivers exactly one SSE chunk, then stays open forever
// (pull is called again, enqueues nothing, resolves) — the shape of a server
// that wedged mid-generation.
function wedgedSseResponse(firstChunk: string): Response {
	const encoder = new TextEncoder();
	let delivered = false;
	return new Response(
		new ReadableStream({
			pull(controller) {
				if (!delivered) {
					delivered = true;
					controller.enqueue(encoder.encode(firstChunk));
				}
				// Never enqueue again: the reader blocks until the guard fires.
			},
		}),
		{ headers: { "Content-Type": "text/event-stream" } },
	);
}

void test("initial-response timeout aborts a server that never answers", async () => {
	const server = Bun.serve({
		port: 0,
		fetch: () => new Promise<Response>(() => {}), // accepts, never responds
	});
	try {
		const backend = new OpenAIBackend({
			baseUrl: `http://127.0.0.1:${server.port}`,
			model: "test",
			initialResponseTimeoutMs: 150,
		});
		let error: unknown;
		try {
			await backend.generate([{ role: "user", content: "hi" }]);
		} catch (e) {
			error = e;
		}
		assert.ok(
			error instanceof BackendError,
			`expected BackendError, got ${String(error)}`,
		);
		assert.equal(error.category, "transient");
		assert.match(error.message, /No response from provider/);
		assert.equal(error.retryable, true);
	} finally {
		server.stop(true);
	}
});

void test("stream idle timeout aborts a stream that goes silent mid-generation", async () => {
	const server = Bun.serve({
		port: 0,
		fetch: () =>
			wedgedSseResponse(
				'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n',
			),
	});
	try {
		const backend = new OpenAIBackend({
			baseUrl: `http://127.0.0.1:${server.port}`,
			model: "test",
			streamIdleTimeoutMs: 150,
		});
		let sawDelta = false;
		let error: unknown;
		try {
			await backend.generate([{ role: "user", content: "hi" }], {
				callbacks: { onDelta: () => (sawDelta = true) },
			});
		} catch (e) {
			error = e;
		}
		assert.ok(sawDelta, "first chunk should have arrived before the wedge");
		assert.ok(
			error instanceof BackendError,
			`expected BackendError, got ${String(error)}`,
		);
		assert.equal(error.category, "transient");
		assert.match(error.message, /No stream data from provider/);
	} finally {
		server.stop(true);
	}
});

void test("timeout guards do not fire on a healthy fast stream", async () => {
	const server = Bun.serve({
		port: 0,
		fetch: () =>
			sseResponse([
				'data: {"choices":[{"delta":{"content":"hel"}}]}\n\n',
				'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
				'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n',
				"data: [DONE]\n\n",
			]),
	});
	try {
		const backend = new OpenAIBackend({
			baseUrl: `http://127.0.0.1:${server.port}`,
			model: "test",
			streamIdleTimeoutMs: 150, // guard active, must not fire
		});
		let content = "";
		const response = await backend.generate([{ role: "user", content: "hi" }], {
			callbacks: { onDelta: delta => (content += delta) },
		});
		assert.equal(content, "hello");
		assert.equal(response.usage?.totalTokens, 5);
	} finally {
		server.stop(true);
	}
});

void test("provider deadline options reject invalid timer values before any request", () => {
	for (const key of [
		"initialResponseTimeoutMs",
		"streamIdleTimeoutMs",
	] as const) {
		for (const value of [
			NaN,
			Infinity,
			-Infinity,
			-1,
			2_147_483_648,
			"10",
			true,
			null,
		]) {
			assert.throws(
				() =>
					new OpenAIBackend({
						baseUrl: "http://127.0.0.1:1",
						model: "test",
						[key]: value as never,
					}),
				RangeError,
			);
		}
		for (const value of [undefined, 0, 0.1, 2_147_483_647]) {
			const backend = new OpenAIBackend({
				baseUrl: "http://127.0.0.1:1",
				model: "test",
				[key]: value,
			});
			assert.ok(backend.withModel("other") instanceof OpenAIBackend);
		}
	}
});

void test("fractional initial-response deadlines round up and produce a retryable timeout", async () => {
	const server = Bun.serve({
		port: 0,
		fetch: () => new Promise<Response>(() => {}),
	});
	try {
		const backend = new OpenAIBackend({
			baseUrl: `http://127.0.0.1:${server.port}`,
			model: "test",
			initialResponseTimeoutMs: 0.1,
		});
		await assert.rejects(
			backend.generate([{ role: "user", content: "hi" }]),
			error =>
				error instanceof BackendError &&
				error.category === "transient" &&
				/No response/.test(error.message),
		);
	} finally {
		server.stop(true);
	}
});

void test("initial-response deadline ends at headers rather than aborting a healthy slow body", async () => {
	const encoder = new TextEncoder();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const server = Bun.serve({
		port: 0,
		fetch: () =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(
							encoder.encode(
								'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n',
							),
						);
						timer = setTimeout(() => {
							controller.enqueue(
								encoder.encode(
									'data: {"choices":[{"delta":{"content":" late"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
								),
							);
							controller.close();
						}, 250);
					},
					cancel() {
						clearTimeout(timer);
					},
				}),
				{ headers: { "Content-Type": "text/event-stream" } },
			),
	});
	try {
		const backend = new OpenAIBackend({
			baseUrl: `http://127.0.0.1:${server.port}`,
			model: "test",
			initialResponseTimeoutMs: 100,
			streamIdleTimeoutMs: 1000,
		});
		let content = "";
		await backend.generate([{ role: "user", content: "hi" }], {
			callbacks: {
				onDelta: delta => {
					content += delta;
				},
			},
		});
		assert.equal(content, "hello late");
	} finally {
		clearTimeout(timer);
		server.stop(true);
	}
});

void test("caller cancellation still reaches the body after the header deadline is released", async () => {
	const controller = new AbortController();
	const server = Bun.serve({
		port: 0,
		fetch: () =>
			wedgedSseResponse(
				'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n',
			),
	});
	try {
		const backend = new OpenAIBackend({
			baseUrl: `http://127.0.0.1:${server.port}`,
			model: "test",
			initialResponseTimeoutMs: 100,
			streamIdleTimeoutMs: 1000,
		});
		await assert.rejects(
			backend.generate([{ role: "user", content: "hi" }], {
				signal: controller.signal,
				callbacks: { onDelta: () => controller.abort() },
			}),
		);
		assert.equal(controller.signal.aborted, true);
	} finally {
		server.stop(true);
	}
});

void test("SSE completion releases an open provider body without waiting for idle timeout", async () => {
	const closed = Promise.withResolvers<void>();
	const encoder = new TextEncoder();
	const server = Bun.serve({
		port: 0,
		fetch: () =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(
							encoder.encode(
								'data: {"choices":[{"delta":{"content":"finished"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}}\n\ndata: [DONE]\n\n',
							),
						);
					},
					cancel() {
						closed.resolve();
					},
				}),
				{ headers: { "Content-Type": "text/event-stream" } },
			),
	});
	try {
		const backend = new OpenAIBackend({
			baseUrl: `http://127.0.0.1:${server.port}`,
			model: "test",
			streamIdleTimeoutMs: 100,
		});
		let content = "";
		const result = await backend.generate([{ role: "user", content: "hi" }], {
			callbacks: {
				onDelta: delta => {
					content += delta;
				},
			},
		});
		assert.equal(content, "finished");
		assert.equal(result.usage?.totalTokens, 3);
		await closed.promise;
	} finally {
		server.stop(true);
	}
});

void test("stalled HTTP error bodies retain rate-limit classification and release the connection", async () => {
	const closed = Promise.withResolvers<void>();
	const server = Bun.serve({
		port: 0,
		fetch: () =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("quota unavailable"));
					},
					cancel() {
						closed.resolve();
					},
				}),
				{ status: 429, headers: { "Retry-After": "2" } },
			),
	});
	try {
		const backend = new OpenAIBackend({
			baseUrl: `http://127.0.0.1:${server.port}`,
			model: "test",
			streamIdleTimeoutMs: 50,
		});
		await assert.rejects(
			backend.generate([{ role: "user", content: "hi" }]),
			error =>
				error instanceof BackendError &&
				error.category === "rate_limit" &&
				error.retryAfterMs === 2000 &&
				/quota unavailable/.test(error.message) &&
				/idle timeout/.test(error.message),
		);
		await closed.promise;
	} finally {
		server.stop(true);
	}
});

void test("oversized provider errors stop capture at the diagnostic byte bound", async () => {
	const closed = Promise.withResolvers<void>();
	const server = Bun.serve({
		port: 0,
		fetch: () =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(
							new TextEncoder().encode(
								"invalid request: " + "x".repeat(100_000),
							),
						);
					},
					cancel() {
						closed.resolve();
					},
				}),
				{ status: 400 },
			),
	});
	try {
		const backend = new OpenAIBackend({
			baseUrl: `http://127.0.0.1:${server.port}`,
			model: "test",
			streamIdleTimeoutMs: 1000,
		});
		await assert.rejects(
			backend.generate([{ role: "user", content: "hi" }]),
			error =>
				error instanceof BackendError &&
				error.category === "client" &&
				error.message.length < 66_000 &&
				/limited to 65536 bytes/.test(error.message),
		);
		await closed.promise;
	} finally {
		server.stop(true);
	}
});

for (const callback of ["onDelta", "onSnapshot", "onToolCallStart"] as const) {
	void test(`provider ${callback} failures propagate unchanged and release the body`, async () => {
		const closed = Promise.withResolvers<void>();
		const marker = new Error(`${callback} host failure`);
		const payload = {
			choices: [
				{
					delta: {
						content: "hello",
						tool_calls: [
							{
								index: 0,
								id: "call",
								function: { name: "noop", arguments: "{}" },
							},
						],
					},
				},
			],
		};
		const server = Bun.serve({
			port: 0,
			fetch: () =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(
								new TextEncoder().encode(
									`data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`,
								),
							);
						},
						cancel() {
							closed.resolve();
						},
					}),
					{ headers: { "Content-Type": "text/event-stream" } },
				),
		});
		try {
			const backend = new OpenAIBackend({
				baseUrl: `http://127.0.0.1:${server.port}`,
				model: "test",
			});
			await assert.rejects(
				backend.generate([{ role: "user", content: "hi" }], {
					callbacks: {
						[callback]: () => {
							throw marker;
						},
					},
				}),
				error => error === marker,
			);
			await closed.promise;
		} finally {
			server.stop(true);
		}
	});
}

void test("malformed SSE JSON and non-object frames remain skippable", async () => {
	const server = Bun.serve({
		port: 0,
		fetch: () =>
			sseResponse([
				"data: {invalid\n\n",
				"data: null\n\n",
				"data: []\n\n",
				'data: {"choices":[{"delta":{"content":"valid"},"finish_reason":"stop"}]}\n\n',
				"data: [DONE]\n\n",
			]),
	});
	try {
		const backend = new OpenAIBackend({
			baseUrl: `http://127.0.0.1:${server.port}`,
			model: "test",
		});
		let content = "";
		await backend.generate([{ role: "user", content: "hi" }], {
			callbacks: {
				onDelta: delta => {
					content += delta;
				},
			},
		});
		assert.equal(content, "valid");
	} finally {
		server.stop(true);
	}
});
