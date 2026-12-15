import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { validateCorpus } from "../contracts/schema.ts";
import { grade } from "../execution/graders.ts";
import {
	fixtureDigest,
	prepareTrialWorkspace,
} from "../execution/workspace.ts";

const root = path.resolve(import.meta.dirname, "..");
const corpus = validateCorpus(
	JSON.parse(readFileSync(path.join(root, "corpus/reliability.json"), "utf8")),
);
// A reference implementation validates the graders, never enters the agent workspace as a hint.
const money = `export function parseCents(price:string):number {
 const text=price.trim(); if(!/^\\d+(?:\\.\\d{1,2})?$/.test(text)) throw new Error("price");
 const [whole,fraction=""]=text.split("."); const cents=BigInt(whole)*100n+BigInt(fraction.padEnd(2,"0"));
 if(cents>BigInt(Number.MAX_SAFE_INTEGER))throw new Error("overflow"); return Number(cents);
}`;
const totals = `import {parseCents} from "./money.ts";
export interface Line {price:string;quantity:number;}
export function totalCents(lines:Line[],discountBps=0,taxBps=0):number {
 for(const rate of [discountBps,taxBps]) if(!Number.isSafeInteger(rate)||rate<0||rate>10000) throw new Error("rate");
 let subtotal=0n;const max=BigInt(Number.MAX_SAFE_INTEGER);
 for(const line of lines){if(!Number.isSafeInteger(line.quantity)||line.quantity<1)throw new Error("quantity");subtotal+=BigInt(parseCents(line.price))*BigInt(line.quantity);if(subtotal>max)throw new Error("overflow");}
 const discounted=(subtotal*BigInt(10000-discountBps)+5000n)/10000n;
 const result=(discounted*BigInt(10000+taxBps)+5000n)/10000n;
 if(result>max)throw new Error("overflow");return Number(result);
}`;
const receipt = (
	prefix: string,
) => `import {totalCents,type Line} from "./totals.ts";
export const DEFAULT_RECEIPT_PREFIX=${JSON.stringify(prefix)};
export function receipt(lines:Line[],discountBps=0,taxBps=0,prefix=DEFAULT_RECEIPT_PREFIX):string {
 const amount=totalCents(lines,discountBps,taxBps);return prefix+" "+Math.floor(amount/100)+"."+String(amount%100).padStart(2,"0");
}`;

for (const task of corpus.tasks) {
	test(`${task.id}: pinned fixture and held-out graders reject defects and accept a correct solution`, async () => {
		const workRoot = mkdtempSync(path.join(tmpdir(), "logician-reliability-"));
		try {
			const resolved = {
				...task,
				fixture: {
					...task.fixture,
					repository: path.resolve(root, "corpus", task.fixture.repository),
				},
			};
			expect(`sha256:${fixtureDigest(resolved.fixture.repository)}`).toBe(
				task.fixture.revision,
			);
			const workspace = prepareTrialWorkspace(resolved, workRoot, "reference");
			const hidden = task.graders.find(
				grader => grader.id === "held-out-contract",
			);
			if (!hidden) throw new Error("Missing held-out grader");
			expect((await grade(hidden, workspace)).passed).toBe(false);
			writeFileSync(path.join(workspace, "src/money.ts"), money);
			writeFileSync(path.join(workspace, "src/totals.ts"), totals);
			writeFileSync(
				path.join(workspace, "src/receipt.ts"),
				receipt(task.id.endsWith("conversation") ? "HARBOR" : "ORDER"),
			);
			for (const grader of task.graders)
				expect((await grade(grader, workspace)).passed).toBe(true);
			// Passing supplied examples is insufficient: a permissive parser is rejected.
			writeFileSync(
				path.join(workspace, "src/money.ts"),
				"export const parseCents=(price:string)=>Math.round(Number(price)*100);",
			);
			expect((await grade(hidden, workspace)).passed).toBe(false);
			const early = task.graders.find(
				grader => grader.id === "early-requirement",
			);
			if (early) {
				writeFileSync(path.join(workspace, "src/receipt.ts"), receipt("ORDER"));
				expect((await grade(early, workspace)).passed).toBe(false);
			}
		} finally {
			rmSync(workRoot, { recursive: true, force: true });
		}
	});
}
