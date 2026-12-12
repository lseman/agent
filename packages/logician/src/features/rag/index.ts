// ── RAG (Retrieval-Augmented Generation) Tools ───────────────────────────────
// Built-in tools backed by @logician/logician/retrieval:
//   - rag_ingest(path, docId?) — ingest a document into the vector store
//   - rag_search(query, k?) — search indexed documents
//   - rag_list() — list indexed document IDs
//   - rag_delete(docId) — remove a document and its chunks
//
// NOTE: RAG imports (IngestionPipeline, TransformersEmbedder) are lazy-loaded
// to defer usearch native module loading until a RAG tool is actually invoked.

import type { Tool, ToolContext } from "../../engine/index.ts";
import type { SearchHit } from "../../retrieval/index.ts";

function requireCwd(ctx: ToolContext): string {
	if (!ctx.cwd) throw new Error("cwd is required for RAG operations.");
	return ctx.cwd;
}

/** Lazily load the RAG module — defers usearch/native init until first call. */
async function loadRag(): Promise<{
	IngestionPipeline: typeof import("../../retrieval/index.ts").IngestionPipeline;
	TransformersEmbedder: typeof import("../../retrieval/index.ts").TransformersEmbedder;
}> {
	const rag = await import("../../retrieval/index.ts");
	return {
		IngestionPipeline: rag.IngestionPipeline,
		TransformersEmbedder: rag.TransformersEmbedder,
	};
}

let _ragModule:
	| Promise<{
			IngestionPipeline: typeof import("../../retrieval/index.ts").IngestionPipeline;
			TransformersEmbedder: typeof import("../../retrieval/index.ts").TransformersEmbedder;
	  }>
	| undefined;

function getRagModule() {
	if (!_ragModule) _ragModule = loadRag();
	return _ragModule;
}

let _embedder: import("../../retrieval/index.ts").IEmbedder | undefined;

async function getEmbedder(): Promise<
	import("../../retrieval/index.ts").IEmbedder
> {
	if (!_embedder) {
		const { TransformersEmbedder } = await getRagModule();
		_embedder = new TransformersEmbedder();
	}
	return _embedder;
}

let _pipelineCache:
	| Map<string, import("../../retrieval/index.ts").IngestionPipeline>
	| undefined;

async function _getPipeline(
	cwd: string,
): Promise<import("../../retrieval/index.ts").IngestionPipeline> {
	let pipeline = _pipelineCache?.get(cwd);
	if (!pipeline) {
		const { IngestionPipeline } = await getRagModule();
		const embedder = await getEmbedder();
		pipeline = new IngestionPipeline(cwd, { embedder, dbName: "logician-rag" });
		if (!_pipelineCache) _pipelineCache = new Map();
		_pipelineCache.set(cwd, pipeline);
	}
	return pipeline;
}

// Built-in tools backed by @logician/logician/retrieval (also available as rag:// URLs):
//   - rag_ingest(path, docId?) — ingest a document into the vector store
//   - rag_search(query, k?) — search indexed documents
//   - rag_list() — list indexed document IDs

export const rag_ingest: Tool = {
	name: "rag_ingest",
	label: "RAG: Ingest",
	description:
		"Ingest a document (PDF, DOCX, etc.) into the RAG vector store for later retrieval. Path must be absolute or relative to cwd.",
	promptSnippet: "Ingest a document into the RAG vector store",
	parameters: {
		type: "object",
		properties: {
			path: {
				type: "string",
				description: "Absolute or relative path to the document file to ingest",
			},
			docId: {
				type: "string",
				description:
					"Optional document ID. If omitted, a default is derived from the file.",
			},
		},
		required: ["path"],
	},
	execute: async (args, ctx) => {
		const filePath = args.path as string;
		if (!filePath) return { content: "Error: path is required", isError: true };

		try {
			const pipeline = await _getPipeline(requireCwd(ctx));
			const doc = await pipeline.ingestFile(
				filePath,
				args.docId as string | undefined,
			);
			return {
				content: JSON.stringify(
					{
						success: true,
						id: doc.id,
						filename: doc.filename,
						chunks: doc.chunks.length,
						extractedAt: new Date(doc.extractedAt).toISOString(),
					},
					null,
					2,
				),
			};
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			return { content: `Error ingesting document: ${msg}`, isError: true };
		}
	},
};

export const rag_search: Tool = {
	name: "rag_search",
	label: "RAG: Search",
	description:
		"Search indexed documents in the RAG vector store. Returns top-k most similar chunks by cosine similarity.",
	promptSnippet: "Search indexed documents in the RAG vector store",
	readOnly: true,
	parameters: {
		type: "object",
		properties: {
			query: { type: "string", description: "Search query text" },
			k: {
				type: "number",
				description: "Number of results to return (default 5)",
			},
		},
		required: ["query"],
	},
	execute: async (args, ctx) => {
		const query = args.query as string;
		if (!query) return { content: "Error: query is required", isError: true };

		try {
			const pipeline = await _getPipeline(requireCwd(ctx));
			const k = Number(args.k ?? 5);
			const results = await pipeline.search(query, k);
			const hits = results.map((h: SearchHit) => {
				const truncated = h.chunk.text.length > 500;
				return {
					id: h.chunk.id,
					documentId: h.chunk.documentId,
					text: h.chunk.text.slice(0, 500),
					...(truncated ? { truncated: true } : {}),
					score: parseFloat(h.score.toFixed(4)),
					metadata: h.chunk.metadata,
				};
			});

			return {
				content: JSON.stringify(
					{ query, results: hits, totalFound: results.length },
					null,
					2,
				),
			};
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			return { content: `Error searching docs: ${msg}`, isError: true };
		}
	},
};

export const rag_list: Tool = {
	name: "rag_list",
	label: "RAG: List",
	description: "List document IDs currently indexed in the RAG vector store.",
	promptSnippet: "List documents indexed in the RAG vector store",
	readOnly: true,
	parameters: { type: "object", properties: {} },
	execute: async (_args, ctx) => {
		try {
			const pipeline = await _getPipeline(requireCwd(ctx));
			const documentIds = await pipeline.listDocuments();
			const chunkCount = await pipeline.countChunks();
			return { content: JSON.stringify({ documentIds, chunkCount }, null, 2) };
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			return { content: `Error listing docs: ${msg}`, isError: true };
		}
	},
};

export const rag_delete: Tool = {
	name: "rag_delete",
	label: "RAG: Delete",
	description:
		"Remove a document and all its chunks from the RAG vector store.",
	promptSnippet: "Delete a document from the RAG vector store",
	parameters: {
		type: "object",
		properties: {
			docId: { type: "string", description: "Document ID to delete" },
		},
		required: ["docId"],
	},
	execute: async (args, ctx) => {
		const docId = args.docId as string;
		if (!docId) return { content: "Error: docId is required", isError: true };

		try {
			const pipeline = await _getPipeline(requireCwd(ctx));
			await pipeline.deleteDocument(docId);
			return { content: JSON.stringify({ success: true, docId }, null, 2) };
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			return { content: `Error deleting doc: ${msg}`, isError: true };
		}
	},
};

export const rag_tools: Tool[] = [rag_ingest, rag_search, rag_list, rag_delete];

// Re-export for rag protocol handler
export { _getPipeline as getPipeline };
