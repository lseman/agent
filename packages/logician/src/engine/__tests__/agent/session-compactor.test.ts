import { describe, expect, test } from "bun:test";
import {
	SessionCompactor,
	type SessionCompactorDependencies,
} from "../../agent/compaction.ts";
import type { AgentConfig } from "../../contracts/config.ts";
import type { Message } from "../../contracts/messages.ts";
import { FakeBackend } from "../fake-backend.ts";

function largeHistory(): Message[] {
	return Array.from({ length: 24 }, (_, index) => ({
		role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
		content: `${index}:${"context ".repeat(1_000)}`,
	}));
}

function dependencies(
	history: () => Message[],
	overrides: Partial<SessionCompactorDependencies> = {},
): SessionCompactorDependencies {
	return {
		backend: () => new FakeBackend([]),
		history,
		historyRevision: () => 0,
		commitHistory: () => true,
		config: () => ({}) as AgentConfig,
		identity: () => ({ sessionId: "session", cwd: "/workspace" }),
		extensionRunner: () => undefined,
		beforeCompact: async () => undefined,
		afterCompact: async () => {},
		persistCompaction: () => {},
		estimateTokens: async () => 50_000,
		contextWindowTokens: () => undefined,
		emit: () => {},
		...overrides,
	};
}

describe("SessionCompactor", () => {
	test("records durable summary metadata through its interface", async () => {
		const persisted: Array<{
			summary: string;
			tokensBefore: number;
			firstKeptEntryId?: string | undefined;
		}> = [];
		const compactor = new SessionCompactor(
			dependencies(() => [], {
				persistCompaction: (summary, tokensBefore, firstKeptEntryId) =>
					persisted.push({ summary, tokensBefore, firstKeptEntryId }),
			}),
		);

		await compactor.recordCompaction(
			[
				{
					role: "compactionSummary",
					content: " durable summary ",
				} as unknown as Message,
				{
					role: "user",
					content: "kept",
					entryId: "entry-kept",
				} as Message & { entryId: string },
			],
			Promise.resolve(12_345),
		);

		expect(persisted).toEqual([
			{
				summary: " durable summary ",
				tokensBefore: 12_345,
				firstKeptEntryId: "entry-kept",
			},
		]);
	});

	test("always completes post-compaction lifecycle when preparation fails", async () => {
		let postCompactCalls = 0;
		const history = largeHistory();
		const compactor = new SessionCompactor(
			dependencies(() => history, {
				beforeCompact: async () => {
					throw new Error("compaction preparation failed");
				},
				afterCompact: async () => {
					postCompactCalls++;
				},
			}),
		);

		await expect(compactor.compact("manual", true)).rejects.toThrow(
			"compaction preparation failed",
		);
		expect(postCompactCalls).toBe(1);
	});

	test("does not overwrite history changed during compaction", async () => {
		let current = largeHistory();
		let revision = 1;
		let persistenceCalls = 0;
		const replacement: Message[] = [{ role: "user", content: "new history" }];
		const compactor = new SessionCompactor(
			dependencies(() => current, {
				historyRevision: () => revision,
				beforeCompact: async () => {
					current = replacement;
					revision++;
					return { summary: "summary" };
				},
				commitHistory: (expectedRevision, compacted) => {
					if (revision !== expectedRevision) return false;
					current = compacted;
					revision++;
					return true;
				},
				persistCompaction: () => {
					persistenceCalls++;
				},
			}),
		);

		expect(await compactor.compact("manual", true)).toBe(0);
		expect(current).toBe(replacement);
		expect(persistenceCalls).toBe(0);
	});
});

for (const stage of ["before", "summary", "after"] as const) {
	test(`cancelled run compaction drops a late ${stage} result and skips completion`, async () => {
		const history = largeHistory().map(message => ({
			role: message.role,
			content: message.content ?? "",
		}));
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const controller = new AbortController();
		let completions = 0;
		let summaries = 0;
		let commits = 0;
		let writes = 0;
		const compactor = new SessionCompactor(
			dependencies(() => history, {
				beforeCompact: async (_ctx, signal) => {
					if (stage === "before") {
						expect(signal).toBeInstanceOf(AbortSignal);
						entered.resolve();
						await release.promise;
						return { summary: "late preset" };
					}
					return undefined;
				},
				afterCompact: async (_completion, signal) => {
					completions++;
					if (stage === "after") {
						entered.resolve();
						await release.promise;
						expect(signal?.aborted).toBe(true);
					}
				},
				commitHistory: () => {
					commits++;
					return true;
				},
				persistCompaction: () => {
					writes++;
				},
			}),
		);
		compactor.configure({ keepRecentTokens: 100, contextWindow: 1000 });
		const running = compactor.compactDuringRun(
			history,
			{
				triggerTokens: 0,
				summarize: async () => {
					summaries++;
					if (stage === "summary") {
						entered.resolve();
						await release.promise;
					}
					return "late summary";
				},
			},
			controller.signal,
		);
		try {
			await entered.promise;
			controller.abort();
			const result = await running;
			expect(result.changed).toBe(false);
			expect(result.messages).toBe(history);
			release.resolve();
			await Bun.sleep(0);
			expect(completions).toBe(stage === "after" ? 1 : 0);
			expect(commits).toBe(0);
			expect(writes).toBe(0);
			expect(summaries).toBe(stage !== "before" ? 1 : 0);
		} finally {
			release.resolve();
			controller.abort();
			await running;
		}
	}, 2000);
}
