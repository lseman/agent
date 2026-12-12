import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { LegroomWorker } from "../../../features/legroom/worker.ts";

const workers: LegroomWorker[] = [];
const repositoryRoot = resolve(import.meta.dirname, "../../../../../..");
const legroomPython = resolve(repositoryRoot, "ecosystem/.venv/bin/python");
afterEach(() => {
	for (const worker of workers.splice(0)) worker.close();
});

void test("LegroomWorker transforms messages through the persistent SDK with an offline tokenizer fixture", async () => {
	const worker = new LegroomWorker({
		python: legroomPython,
		// Exercise the real SDK and token-counting path without downloading a
		// model vocabulary when CI supplies a fresh temporary directory.
		args: [
			"-c",
			`
import tiktoken
import tiktoken.load
import legroom.analysis.tokenizer as tokenizer
from legroom.integration.sdk_worker import main

def forbid_download(url):
    raise RuntimeError("SDK integration fixture must not download tokenizer assets")

tiktoken.load.read_file = forbid_download
encoding = tiktoken.Encoding(
    name="sdk-fixture-bytes",
    pat_str=r"[\\s\\S]",
    mergeable_ranks={bytes([i]): i for i in range(256)},
    special_tokens={},
)
tokenizer.get_encoding = lambda model: encoding
main()
`,
		],
		config: { optimize: false },
		failOpen: false,
	});
	workers.push(worker);
	const messages = [{ role: "user", content: "hello 🌱" }];

	assert.deepEqual(await worker.compress(messages, "gpt-4o"), messages);
	assert.deepEqual(await worker.compress([], "gpt-4o"), []);
});

void test("LegroomWorker fails open when the worker cannot start", async () => {
	const worker = new LegroomWorker({
		python: "/definitely/missing/python",
		timeoutMs: 100,
		failOpen: true,
	});
	workers.push(worker);
	const messages = [{ role: "user", content: "unchanged" }];

	assert.strictEqual(await worker.compress(messages, "gpt-4o"), messages);
});

void test("LegroomWorker surfaces SDK errors when fail-open is disabled", async () => {
	const worker = new LegroomWorker({
		python: legroomPython,
		config: { unknown_option: true },
		failOpen: false,
	});
	workers.push(worker);

	await assert.rejects(
		worker.compress([], "gpt-4o"),
		/unknown compression config field/,
	);
});
