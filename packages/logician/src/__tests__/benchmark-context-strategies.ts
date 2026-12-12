/**
 * Context-strategy comparison benchmark (offline, deterministic).
 *
 * Compares two Logician context-management strategies on the same synthetic
 * corpus of "needle facts" embedded in filler documents:
 *
 *   Arm A — snapcompact:  compact the full session history into a foveated
 *            archive and measure how much information survives at various
 *            frame budgets (compression ratio, needle retention, token cost).
 *   Arm B — RAG retrieval: chunk + index the corpus in HybridVectorStore and
 *            measure retrieval quality (P@k / Recall / MRR / NDCG) for
 *            needle queries under several dense/sparse weight configurations.
 *   Arm C — baseline:     full-corpus stuffing token cost (no management).
 *
 * Everything is offline and deterministic: a seeded PRNG builds the corpus,
 * SeededEmbedder provides hash-based vectors (no network), and snapcompact
 * runs with render:false (no native PNG path). The dense route therefore
 * carries no semantic signal — it validates the retrieval machinery, not
 * embedding quality, and is reported as such.
 *
 * Usage:
 *   bun packages/logician/src/__tests__/benchmark-context-strategies.ts \
 *       [--docs 120] [--queries 60] [--out report.json] [--keep-store]
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompactableMessage } from "../engine/context/compaction/bitmap/index.ts";
import {
	compact,
	SNAPCOMPACT_PRESERVE_KEY,
} from "../engine/context/compaction/bitmap/index.ts";
import type { RAGChunk } from "../retrieval/index.ts";
import {
	evaluateRetrieval,
	HybridVectorStore,
	recursiveChunk,
	SeededEmbedder,
} from "../retrieval/index.ts";

// ── CLI flags ────────────────────────────────────────────────────────────────

function flag(name: string, fallback: string): string {
	const i = process.argv.indexOf(`--${name}`);
	return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const DOC_COUNT = Number(flag("docs", "120"));
const QUERY_CAP = Number(flag("queries", "60"));
const OUT_PATH = process.argv.includes("--out") ? flag("out", "") : "";
const KEEP_STORE = process.argv.includes("--keep-store");

// ── Deterministic corpus ─────────────────────────────────────────────────────

/** mulberry32 — small deterministic PRNG. */
function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const FILLER_WORDS = [
	"pipeline",
	"buffer",
	"kernel",
	"socket",
	"ledger",
	"cache",
	"worker",
	"segment",
	"archive",
	"monitor",
	"scheduler",
	"replica",
	"handshake",
	"payload",
	"throughput",
	"backpressure",
	"quorum",
	"checkpoint",
	"epoch",
	"shard",
	"cursor",
	"batch",
	"index",
	"journal",
	"token",
	"window",
];

const SUBJECTS = [
	"shard KESTREL",
	"node ORION-7",
	"cache DELTA-3",
	"queue HELIX-9",
	"cluster LYRA-2",
	"volume ZEPHYR-5",
	"gateway VEGA-1",
	"store CYGNUS-8",
];

const METRICS = [
	"retry ceiling",
	"timeout window",
	"replica count",
	"quota limit",
	"flush interval",
	"eviction threshold",
	"batch size",
	"lease duration",
];

interface Needle {
	id: string;
	text: string; // exact line embedded in a document
	query: string; // natural-language question sharing lexical tokens
}

interface Doc {
	id: string;
	text: string;
	needleIds: string[];
}

function buildCorpus(docCount: number): { docs: Doc[]; needles: Needle[] } {
	const rand = mulberry32(0x5eed_1024);
	const docs: Doc[] = [];
	const needles: Needle[] = [];

	for (let d = 0; d < docCount; d++) {
		const id = `doc-${String(d).padStart(3, "0")}`;
		const fillerParts: string[] = [];
		for (let p = 0; p < 4; p++) {
			const words: string[] = [];
			const len = 24 + Math.floor(rand() * 16);
			for (let w = 0; w < len; w++) {
				words.push(FILLER_WORDS[Math.floor(rand() * FILLER_WORDS.length)]);
			}
			fillerParts.push(words.join(" "));
		}

		const needleIds: string[] = [];
		const needleCount = 1 + Math.floor(rand() * 2); // 1-2 needles per doc
		for (let n = 0; n < needleCount; n++) {
			const nid = `needle-${String(needles.length).padStart(4, "0")}`;
			const subject = SUBJECTS[Math.floor(rand() * SUBJECTS.length)];
			const metric = METRICS[Math.floor(rand() * METRICS.length)];
			const value = `${1 + Math.floor(rand() * 999)} ${
				rand() > 0.5 ? "attempts" : "seconds"
			}`;
			const needle: Needle = {
				id: nid,
				text: `NEEDLE-${nid}: the ${metric} for ${subject} is ${value}`,
				query: `what is the ${metric} for ${subject}`,
			};
			needles.push(needle);
			needleIds.push(nid);
			fillerParts.splice(
				1 + Math.floor(rand() * (fillerParts.length - 1)),
				0,
				needle.text,
			);
		}

		docs.push({ id, text: fillerParts.join("\n\n"), needleIds });
	}
	return { docs, needles };
}

// ── Arm C — baseline (full stuffing) ────────────────────────────────────────

const CHARS_PER_TOKEN = 4;

function armBaseline(docs: Doc[]) {
	const chars = docs.reduce((sum, d) => sum + d.text.length, 0);
	return {
		corpusChars: chars,
		corpusTokensEstimate: Math.ceil(chars / CHARS_PER_TOKEN),
	};
}

// ── Arm A — snapcompact ──────────────────────────────────────────────────────

interface SnapcompactRow {
	maxFrames: number;
	archivedChars: number;
	truncatedChars: number;
	keptChars: number;
	charRetentionPct: number;
	needleRetentionPct: number;
	needlesKept: number;
	textChannelTokens: number;
	visionFrameTokens: number; // 200 per frame if rendered (production mode)
	frames: number;
	compactMs: number;
}

async function armSnapcompact(
	docs: Doc[],
	needles: Needle[],
): Promise<{ rows: SnapcompactRow[]; messages: CompactableMessage[] }> {
	// Simulate an agent session: the user asks to load each document, the
	// assistant replies with its content as a text block.
	const messages: CompactableMessage[] = [];
	for (const doc of docs) {
		messages.push({ role: "user", content: `Load ${doc.id}` });
		messages.push({
			role: "assistant",
			content: [{ type: "text", text: doc.text }],
		});
	}

	const budgets = [1, 4, 16, 60];
	const rows: SnapcompactRow[] = [];

	for (const maxFrames of budgets) {
		const start = performance.now();
		const result = await compact(messages, {
			maxFrames,
			render: false, // deterministic text-only mode; no native PNG path
		});
		const elapsedMs = performance.now() - start;

		const archive = result.preserveData?.[SNAPCOMPACT_PRESERVE_KEY] as
			| {
					text?: string;
					textHead?: string;
					textTail?: string;
					truncatedChars?: number;
			  }
			| undefined;
		const keptText = (archive?.text ?? "") + "\n" + result.summary;

		let needlesKept = 0;
		for (const needle of needles) {
			if (keptText.includes(needle.text)) needlesKept++;
		}

		// archivedChars excludes what planArchive dropped, so retention must be
		// measured against kept + truncated (the full normalized payload).
		const keptChars = archive?.text?.length ?? 0;
		const truncatedChars = archive?.truncatedChars ?? 0;
		const totalPayloadChars = keptChars + truncatedChars;
		const textChannelChars =
			(archive?.textHead?.length ?? 0) +
			(archive?.textTail?.length ?? 0) +
			result.summary.length;

		rows.push({
			maxFrames,
			archivedChars: result.archivedChars,
			truncatedChars,
			keptChars,
			charRetentionPct: round1((keptChars / totalPayloadChars) * 100),
			needleRetentionPct: round1((needlesKept / needles.length) * 100),
			needlesKept,
			textChannelTokens: Math.ceil(textChannelChars / CHARS_PER_TOKEN),
			visionFrameTokens: (result.frames?.length ?? 0) * 200,
			frames: result.frames?.length ?? 0,
			compactMs: round1(elapsedMs),
		});
	}

	return { rows, messages };
}

// ── Arm B — RAG retrieval ────────────────────────────────────────────────────

interface RagConfigRow {
	config: string;
	denseWeight: number;
	sparseWeight: number;
	precisionAt5: number;
	recall: number;
	mrr: number;
	ndcgAt5: number;
	retrievalMs: number;
	contextTokensPerQuery: number; // avg top-5 chunk chars / 4
}

async function armRag(
	docs: Doc[],
	needles: Needle[],
	storeDir: string,
	trace: (msg: string) => void = () => {},
): Promise<{ rows: RagConfigRow[]; ingestMs: number; chunkCount: number }> {
	// Isolate storage under the benchmark temp dir (resolveStoragePaths keys
	// off XDG_DATA_HOME at construction time).
	process.env.XDG_DATA_HOME = storeDir;

	trace("rag: constructing embedder + store...");
	const embedder = new SeededEmbedder(384);
	const store = new HybridVectorStore(storeDir, {
		dbName: "bench-context-strategies",
		dimension: 384,
	});
	trace("rag: store constructed");

	// Chunk + embed + add.
	const ingestStart = performance.now();
	const allChunks: RAGChunk[] = [];
	trace("rag: chunking + embedding...");
	for (const [di, doc] of docs.entries()) {
		if (di % 20 === 0) trace(`rag: doc ${di}/${docs.length}`);
		const chunks = recursiveChunk(doc.text, { chunkSize: 512, overlap: 64 });
		for (let i = 0; i < chunks.length; i++) {
			chunks[i].id = `${doc.id}_chunk_${i}`;
			chunks[i].documentId = doc.id;
			chunks[i].metadata = { source: doc.id };
		}
		const vectors = await embedder.embedBatch(chunks.map(c => c.text));
		void vectors;
		for (let i = 0; i < chunks.length; i++) {
			chunks[i].vector = vectors[i];
		}
		allChunks.push(...chunks);
	}
	trace(`rag: ${allChunks.length} chunks embedded, adding to store...`);
	await store.add(allChunks);
	trace("rag: store.add done");
	const ingestMs = performance.now() - ingestStart;

	// Ground truth: chunks whose text contains each needle line.
	trace("rag: building ground truth...");
	const queries = needles.slice(0, QUERY_CAP).map(needle => ({
		query: needle.query,
		expectedIds: allChunks
			.filter(c => c.text.includes(needle.text))
			.map(c => c.id),
	}));

	const configs: Array<{
		name: string;
		denseWeight: number;
		sparseWeight: number;
	}> = [
		{ name: "bm25-only", denseWeight: 0, sparseWeight: 1 },
		{ name: "hybrid-default", denseWeight: 0.6, sparseWeight: 0.4 },
		{ name: "dense-only(hash)", denseWeight: 1, sparseWeight: 0 },
	];

	const rows: RagConfigRow[] = [];
	trace(
		`rag: evaluating ${queries.length} queries x ${configs.length} configs...`,
	);
	for (const config of configs) {
		trace(`rag: config ${config.name}...`);
		const searchFn = async (query: string, topK: number) => {
			const vector = await embedder.embed(query);
			return store.searchHybrid(query, vector, topK, {
				denseWeight: config.denseWeight,
				sparseWeight: config.sparseWeight,
			});
		};

		const summary = await evaluateRetrieval(queries, searchFn, {
			topK: 5,
			candidates: 20,
		});

		// Context cost of the delivered top-5 for the default hybrid config.
		let contextChars = 0;
		if (config.name === "hybrid-default") {
			for (const q of queries) {
				const vector = await embedder.embed(q.query);
				const hits = await store.searchHybrid(q.query, vector, 5, config);
				contextChars += hits.reduce((s, h) => s + h.chunk.text.length, 0);
			}
		}

		rows.push({
			config: config.name,
			denseWeight: config.denseWeight,
			sparseWeight: config.sparseWeight,
			precisionAt5: round4(summary.avgPrecision),
			recall: round4(summary.avgRecall),
			mrr: round4(summary.avgMRR),
			ndcgAt5: round4(summary.avgNDCG),
			retrievalMs: round1(summary.latency?.retrieval_ms ?? 0),
			contextTokensPerQuery:
				config.name === "hybrid-default" && queries.length > 0
					? Math.ceil(contextChars / queries.length / CHARS_PER_TOKEN)
					: -1,
		});
	}

	trace("rag: clearing store...");
	await store.clear();
	trace("rag: clear done");
	return { rows, ingestMs: round1(ingestMs), chunkCount: allChunks.length };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function round1(n: number): number {
	return Math.round(n * 10) / 10;
}
function round4(n: number): number {
	return Math.round(n * 10000) / 10000;
}

// ── Report ───────────────────────────────────────────────────────────────────

function renderMarkdown(report: Record<string, unknown>): string {
	const lines: string[] = [];
	lines.push("# Context-strategy benchmark (offline, deterministic)");
	lines.push("");
	const corpus = report.corpus as Record<string, number>;
	lines.push(
		`Corpus: ${corpus.docs} docs, ${corpus.needles} needles, ` +
			`${corpus.chars} chars (~${corpus.tokens} tokens if stuffed whole).`,
	);
	lines.push("");

	const snap = report.snapcompact as SnapcompactRow[];
	lines.push("## Arm A — snapcompact (render:false, budget sweep)");
	lines.push("");
	lines.push(
		"| maxFrames | kept chars | retention % | needle retention % | text tokens | vision tokens* | compact ms |",
	);
	lines.push("|---:|---:|---:|---:|---:|---:|---:|");
	for (const r of snap) {
		lines.push(
			`| ${r.maxFrames} | ${r.keptChars} | ${r.charRetentionPct} | ` +
				`${r.needleRetentionPct} (${r.needlesKept}/${corpus.needles}) | ` +
				`${r.textChannelTokens} | ${r.visionFrameTokens} | ${r.compactMs} |`,
		);
	}
	lines.push("");
	lines.push(
		"\\* vision tokens = 200 per frame in production (render:true) mode; " +
			"this run used render:false so frames carry no PNG data.",
	);
	lines.push("");

	const rag = report.rag as RagConfigRow[];
	lines.push(
		`## Arm B — RAG retrieval (${report.chunkCount} chunks, ingest ${report.ingestMs} ms)`,
	);
	lines.push("");
	lines.push(
		"| config | P@5 | Recall | MRR | NDCG@5 | retrieval ms | context tokens/query |",
	);
	lines.push("|---|---:|---:|---:|---:|---:|---:|");
	for (const r of rag) {
		lines.push(
			`| ${r.config} | ${r.precisionAt5} | ${r.recall} | ${r.mrr} | ` +
				`${r.ndcgAt5} | ${r.retrievalMs} | ` +
				`${r.contextTokensPerQuery >= 0 ? r.contextTokensPerQuery : "n/a"} |`,
		);
	}
	lines.push("");

	lines.push("## Caveats");
	lines.push("");
	lines.push(
		"- SeededEmbedder is a deterministic hash embedding with no semantic " +
			"signal; the dense route validates retrieval machinery, not model " +
			"quality. BM25 carries the lexical signal here.",
	);
	lines.push(
		"- snapcompact ran with render:false: retention is measured in the text " +
			"channel (kept archive + summary). In production the imaged middle is " +
			"PNG frames readable by vision models — coverage beyond the text " +
			"channel is not measurable offline.",
	);
	lines.push(
		"- Needle queries share lexical tokens with the needle lines by design; " +
			"real user phrasing would be harder for pure BM25.",
	);
	lines.push(
		"- Deterministic by construction: fixed PRNG seed, hash embedder, no " +
			"network. Re-running produces identical numbers modulo timing.",
	);
	return lines.join("\n");
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
	const started = performance.now();
	const trace = (msg: string) => console.error(`[bench] ${msg}`);
	trace(`building corpus (${DOC_COUNT} docs)...`);
	const { docs, needles } = buildCorpus(DOC_COUNT);
	trace(`corpus ready: ${docs.length} docs, ${needles.length} needles`);

	const baseline = armBaseline(docs);
	trace("arm A: snapcompact...");
	const snap = await armSnapcompact(docs, needles);
	trace("arm A done");

	const cacheRoot = join(
		process.env.XDG_CACHE_HOME?.startsWith("/")
			? process.env.XDG_CACHE_HOME
			: join(process.env.HOME ?? tmpdir(), ".cache"),
		"logician-validation",
	);
	mkdirSync(cacheRoot, { recursive: true });
	const storeDir = join(
		cacheRoot,
		"bench-context-strategies-store",
		String(Date.now()),
	);
	mkdirSync(storeDir, { recursive: true });

	const ragResult = await (async () => {
		try {
			trace("arm B: RAG ingest + eval...");
			const result = await armRag(docs, needles, storeDir, trace);
			trace("arm B done");
			return result;
		} finally {
			if (!KEEP_STORE) rmSync(storeDir, { recursive: true, force: true });
		}
	})();

	const corpusChars = docs.reduce((s, d) => s + d.text.length, 0);
	const report = {
		generatedAt: new Date().toISOString(),
		corpus: {
			docs: docs.length,
			needles: needles.length,
			chars: corpusChars,
			tokens: baseline.corpusTokensEstimate,
		},
		baseline,
		snapcompact: snap.rows,
		rag: ragResult.rows,
		chunkCount: ragResult.chunkCount,
		ingestMs: ragResult.ingestMs,
		totalMs: round1(performance.now() - started),
	};

	const markdown = renderMarkdown(report);
	console.log(markdown);

	if (OUT_PATH) {
		writeFileSync(OUT_PATH, JSON.stringify(report, null, 2));
		console.error(`\nJSON report written to ${OUT_PATH}`);
	}
}

await main();
