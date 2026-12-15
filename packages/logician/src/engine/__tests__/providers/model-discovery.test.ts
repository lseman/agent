import { expect, test } from "bun:test";
import { BackendError, OpenAIBackend } from "../../providers/backend.ts";
import { discoverServedModel } from "../../providers/model-discovery.ts";

function completion() {
	return new Response(
		`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
		{ headers: { "Content-Type": "text/event-stream" } },
	);
}
function fixture(
	options: {
		swapOnFirstChat?: boolean;
		alwaysReject?: boolean;
		other404?: boolean;
		advertised?: unknown;
	} = {},
) {
	let served = "first-model";
	const requests: Array<{
		method: string;
		path: string;
		auth: string | null;
		model?: string;
	}> = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			const url = new URL(request.url);
			const record: (typeof requests)[number] = {
				method: request.method,
				path: url.pathname,
				auth: request.headers.get("authorization"),
			};
			requests.push(record);
			if (request.method === "GET")
				return Response.json(options.advertised ?? { data: [{ id: served }] });
			const body = (await request.json()) as { model: string };
			record.model = body.model;
			if (
				options.swapOnFirstChat &&
				requests.filter(r => r.method === "POST").length === 1
			)
				served = "replacement-model";
			if (options.alwaysReject || options.other404 || body.model !== served)
				return Response.json(
					{
						error: {
							code: options.other404 ? "missing_route" : "model_not_found",
							message: "not loaded",
						},
					},
					{ status: 404 },
				);
			return completion();
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}`,
		requests,
		swap: (model: string) => {
			served = model;
		},
		close: () => server.stop(true),
	};
}

test("automatic requests discover the served model, carry auth and observe later model swaps", async () => {
	const f = fixture();
	try {
		const resolved: string[] = [];
		const backend = new OpenAIBackend({
			baseUrl: `${f.url}/v1/`,
			model: "auto",
			onModelResolved: model => resolved.push(model),
		});
		const options = { headers: { Authorization: "Bearer fixture-token" } };
		expect((await backend.generate([], options)).content).toBe("ok");
		expect(backend.model).toBe("first-model");
		f.swap("replacement-model");
		await backend.generate([], options);
		expect(backend.model).toBe("replacement-model");
		expect(resolved).toEqual(["first-model", "replacement-model"]);
		expect(f.requests.map(r => r.model).filter(Boolean)).toEqual([
			"first-model",
			"replacement-model",
		]);
		expect(f.requests.every(r => r.auth === "Bearer fixture-token")).toBe(true);
		expect(f.requests.filter(r => r.method === "GET").map(r => r.path)).toEqual(
			["/v1/models", "/v1/models"],
		);
	} finally {
		f.close();
	}
});

test("a load change between discovery and chat triggers one rediscovery and rebuilds the payload", async () => {
	const f = fixture({ swapOnFirstChat: true });
	try {
		const backend = new OpenAIBackend({ baseUrl: f.url, model: "auto" });
		const inspected: unknown[] = [];
		await backend.generate([], {
			transformPayload: body => {
				inspected.push(body.model);
				return body;
			},
		});
		expect(inspected).toEqual(["first-model", "replacement-model"]);
		expect(f.requests.map(r => r.method)).toEqual([
			"GET",
			"POST",
			"GET",
			"POST",
		]);
		expect(backend.model).toBe("replacement-model");
	} finally {
		f.close();
	}
});

test("model-not-found recovery is bounded and other 404 errors are not retried", async () => {
	for (const other404 of [false, true]) {
		const f = fixture({ alwaysReject: true, other404 });
		try {
			await expect(
				new OpenAIBackend({ baseUrl: f.url, model: "auto" }).generate([]),
			).rejects.toBeInstanceOf(BackendError);
			expect(f.requests.filter(r => r.method === "POST")).toHaveLength(
				other404 ? 1 : 2,
			);
		} finally {
			f.close();
		}
	}
});

test("explicit identifiers stay pinned and do not perform discovery or silently switch models", async () => {
	const f = fixture();
	try {
		const pinned = new OpenAIBackend({ baseUrl: f.url, model: "first-model" });
		await pinned.generate([]);
		f.swap("replacement-model");
		await expect(pinned.generate([])).rejects.toMatchObject({ status: 404 });
		expect(f.requests.every(r => r.method === "POST")).toBe(true);
		expect(f.requests.map(r => r.model)).toEqual([
			"first-model",
			"first-model",
		]);
	} finally {
		f.close();
	}
});

test("endpoint clones discover independently and an empty identifier also means automatic", async () => {
	const first = fixture(),
		second = fixture();
	second.swap("other-server-model");
	try {
		const original = new OpenAIBackend({ baseUrl: first.url, model: "" });
		const remote = original.withEndpoint("auto", second.url);
		await original.generate([]);
		await remote.generate([]);
		expect(original.model).toBe("first-model");
		expect(remote.model).toBe("other-server-model");
	} finally {
		first.close();
		second.close();
	}
});

for (const data of [
	{ data: [] },
	{ data: [{ id: "one" }, { id: "two" }] },
	{ models: ["one"] },
	{ data: [{ id: "" }, { id: 42 }] },
]) {
	test(`invalid or ambiguous discovery never sends a chat request: ${JSON.stringify(data)}`, async () => {
		const f = fixture({ advertised: data });
		try {
			await expect(
				new OpenAIBackend({ baseUrl: f.url, model: "auto" }).generate([]),
			).rejects.toMatchObject({ category: "client" });
			expect(f.requests.filter(r => r.method === "POST")).toHaveLength(0);
		} finally {
			f.close();
		}
	});
}

test("discovery cancellation stops before any chat and publishes no model change", async () => {
	const entered = Promise.withResolvers<void>();
	const controller = new AbortController();
	let posts = 0,
		published = 0;
	const server = Bun.serve({
		port: 0,
		fetch(request) {
			if (request.method === "POST") posts++;
			entered.resolve();
			return new Promise<Response>(() => {});
		},
	});
	try {
		const backend = new OpenAIBackend({
			baseUrl: `http://127.0.0.1:${server.port}`,
			model: "auto",
			onModelResolved: () => {
				published++;
			},
		});
		const pending = backend.generate([], { signal: controller.signal });
		await entered.promise;
		const reason = new Error("cancel discovery");
		controller.abort(reason);
		await expect(pending).rejects.toBe(reason);
		expect(posts).toBe(0);
		expect(published).toBe(0);
	} finally {
		server.stop(true);
	}
});

test("a wedged discovery is bounded by its timeout", async () => {
	const server = Bun.serve({
		port: 0,
		fetch: () => new Promise<Response>(() => {}),
	});
	try {
		await expect(
			discoverServedModel(`http://127.0.0.1:${server.port}`, { timeoutMs: 30 }),
		).rejects.toMatchObject({ category: "transient" });
	} finally {
		server.stop(true);
	}
});
