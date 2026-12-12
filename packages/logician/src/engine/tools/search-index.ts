import type { Tool } from "../contracts/messages.ts";

function terms(text: string): string[] {
	return (
		text
			.replace(/([\p{Ll}\d])(\p{Lu})/gu, "$1 $2")
			.toLowerCase()
			.match(/[\p{L}\p{N}]+/gu) ?? []
	);
}

interface Document {
	tool: Tool;
	weights: Map<string, number>;
	length: number;
}

interface Candidate {
	name: string;
	exact: boolean;
	score: number;
	matched: number;
}

function compare(left: Candidate, right: Candidate): number {
	return (
		Number(right.exact) - Number(left.exact) ||
		right.matched - left.matched ||
		right.score - left.score ||
		left.name.localeCompare(right.name)
	);
}

/** A worst-first heap keeps selection bounded without changing ranking. */
function selectBest(
	candidates: Iterable<Candidate>,
	limit: number,
): Candidate[] {
	const heap: Candidate[] = [];
	for (const candidate of candidates) {
		if (heap.length < limit) {
			heap.push(candidate);
			let index = heap.length - 1;
			while (index > 0) {
				const parent = Math.floor((index - 1) / 2);
				const current = heap[index];
				const above = heap[parent];
				if (!current || !above || compare(current, above) <= 0) break;
				[heap[index], heap[parent]] = [above, current];
				index = parent;
			}
			continue;
		}
		const worst = heap[0];
		if (!worst || compare(candidate, worst) >= 0) continue;
		heap[0] = candidate;
		let index = 0;
		while (true) {
			let child = index * 2 + 1;
			const left = heap[child];
			const right = heap[child + 1];
			if (!left) break;
			if (right && compare(right, left) > 0) child++;
			const below = heap[child];
			const current = heap[index];
			if (!below || !current || compare(below, current) <= 0) break;
			[heap[index], heap[child]] = [below, current];
			index = child;
		}
	}
	return heap.sort(compare);
}

/** Incremental lexical index. Search only discovers tools; dispatch remains exact. */
export class ToolSearchIndex {
	private readonly documents = new Map<string, Document>();
	private readonly postings = new Map<string, Map<string, number>>();
	private totalLength = 0;
	set(tool: Tool): void {
		this.delete(tool.name);
		const weights = new Map<string, number>();
		const add = (text: string, weight: number) => {
			for (const term of terms(text))
				weights.set(term, (weights.get(term) ?? 0) + weight);
		};
		add(tool.name, 8);
		add((tool.label ?? "").slice(0, 256), 4);
		add((tool.promptSnippet ?? "").slice(0, 1000), 2);
		add(`${tool.origin?.server ?? ""} ${tool.origin?.tool ?? ""}`, 4);
		add(tool.description.slice(0, 4000), 1);
		add(Object.keys((tool.parameters.properties ?? {}) as object).join(" "), 2);
		const length = weights.size;
		this.documents.set(tool.name, { tool, weights, length });
		this.totalLength += length;
		for (const [term, weight] of weights) {
			let posting = this.postings.get(term);
			if (!posting) {
				posting = new Map();
				this.postings.set(term, posting);
			}
			posting.set(tool.name, weight);
		}
	}
	delete(name: string): void {
		const document = this.documents.get(name);
		if (!document) return;
		this.totalLength -= document.length;
		this.documents.delete(name);
		for (const term of document.weights.keys()) {
			const posting = this.postings.get(term);
			posting?.delete(name);
			if (posting?.size === 0) this.postings.delete(term);
		}
	}
	clear(): void {
		this.documents.clear();
		this.postings.clear();
		this.totalLength = 0;
	}
	search(query: string, limit?: number): Tool[] {
		if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0))
			return [];
		const exactName = query.trim();
		const exact = this.documents.get(exactName);
		if (limit === 1 && exact) return [exact.tool];
		const tokens = [...new Set(terms(query))].slice(0, 24);
		const scores = new Map<string, Candidate>();
		const average = this.totalLength / Math.max(1, this.documents.size);
		for (const token of tokens) {
			const posting = this.postings.get(token);
			if (!posting) continue;
			const idf = Math.log(
				1 + (this.documents.size - posting.size + 0.5) / (posting.size + 0.5),
			);
			for (const [name, weight] of posting) {
				const document = this.documents.get(name);
				if (!document) continue;
				let candidate = scores.get(name);
				if (!candidate) {
					candidate = { name, exact: name === exactName, score: 0, matched: 0 };
					scores.set(name, candidate);
				}
				const score =
					(idf * weight * 2.2) /
					(weight +
						1.2 * (0.25 + (0.75 * document.length) / Math.max(1, average)));
				candidate.score += score;
				candidate.matched++;
			}
		}
		const ranked =
			limit === undefined || scores.size <= limit
				? [...scores.values()].sort(compare)
				: selectBest(scores.values(), limit);
		return ranked.flatMap(({ name }) => {
			const tool = this.documents.get(name)?.tool;
			return tool ? [tool] : [];
		});
	}
}
