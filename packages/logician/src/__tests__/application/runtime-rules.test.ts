import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { RuntimeRules } from "../../application/rules/runtime-rules.ts";

function fixture(label: string, question = false) {
	const root = mkdtempSync("/tmp/logician-runtime-rules-");
	mkdirSync(`${root}/.logician/rules`, { recursive: true });
	writeFileSync(
		`${root}/.logician/rules/collision.md`,
		`---\ndescription: ${label}\nscope: text\n${question ? 'question: "Should a warning be given?"' : 'condition: "NEVER_MATCH_RUNTIME_RULE"'}\n---\n${label} content\n`,
	);
	return root;
}

test("rule discovery honors trust and suppresses late publication after close", async () => {
	const root = fixture("private");
	let changes = 0;
	const options = {
		cwd: root,
		settings: { builtinRules: false },
		coordinator: { interrupt: () => {}, followUp: () => {}, emit: () => {} },
		reportDiscoveryError: () => {},
		changed: () => {
			changes++;
		},
	};
	const untrusted = new RuntimeRules({ ...options, trusted: false });
	const closed = new RuntimeRules({ ...options, trusted: true });
	closed.close();
	try {
		expect(await untrusted.waitReady()).toBe(true);
		expect(await closed.waitReady()).toBe(false);
		expect(await untrusted.protocol.complete("collision")).toEqual([]);
		expect(await closed.protocol.complete("collision")).toEqual([]);
		expect(changes).toBe(0);
	} finally {
		untrusted.close();
		closed.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("closing rules aborts a pending judge without publishing a late warning", async () => {
	const root = fixture("judged", true);
	const entered = Promise.withResolvers<AbortSignal>();
	const aborted = Promise.withResolvers<void>();
	const effects: unknown[] = [];
	let judgeCalls = 0;
	const rules = new RuntimeRules({
		cwd: root,
		trusted: true,
		settings: { builtinRules: false },
		coordinator: {
			interrupt: text => effects.push(text),
			followUp: text => effects.push(text),
			emit: () => {},
			onJudgeError: error => effects.push(error),
			judge: async ({ signal }) => {
				judgeCalls++;
				if (signal?.aborted) throw signal.reason;
				if (!signal) throw new Error("Missing judge signal");
				entered.resolve(signal);
				return new Promise<string>((_resolve, reject) =>
					signal.addEventListener(
						"abort",
						() => {
							aborted.resolve();
							reject(signal.reason);
						},
						{ once: true },
					),
				);
			},
		},
		reportDiscoveryError: error => effects.push(error),
		changed: () => {},
	});
	try {
		await rules.waitReady();
		rules.coordinator.onAssistantResponse("Sample text");
		const signal = await entered.promise;
		rules.close();
		await aborted.promise;
		await Promise.resolve();
		rules.coordinator.onAssistantResponse("Late text after closure");
		await Promise.resolve();
		expect(judgeCalls).toBe(1);
		expect(signal.aborted).toBe(true);
		expect(effects).toEqual([]);
	} finally {
		rules.close();
		rmSync(root, { recursive: true, force: true });
	}
}, 3000);

test("actual runtimes keep discovered rule content and completion isolated", async () => {
	const first = fixture("ALPHA");
	const second = fixture("BETA");
	const modulePath = new URL(
		"../../application/agent-runtime.ts",
		import.meta.url,
	).pathname;
	const source = `import { AgentRuntime } from ${JSON.stringify(modulePath)};
const options = {baseUrl:"http://127.0.0.1:1", model:"test", projectTrusted:true, runtimeHooksEnabled:false, autoStartMcp:false, ttsr:{builtinRules:false,judge:false}};
const a = new AgentRuntime({...options,cwd:${JSON.stringify(first)}});
const b = new AgentRuntime({...options,cwd:${JSON.stringify(second)}});
try {
 await a.init(); await b.init();
 const alpha = await a.completeInternalUrl("rule", "collision");
 const beta = await b.completeInternalUrl("rule", "collision");
 if (alpha[0]?.description !== "ALPHA" || beta[0]?.description !== "BETA") throw new Error("Rule completion crossed runtimes");
 const readA = a.getTools().get("read"); const readB = b.getTools().get("read");
 const contentA = JSON.stringify(await readA.execute({path:"rule://collision"},{cwd:${JSON.stringify(first)}}));
 const listA = JSON.stringify(await readA.execute({path:"rule://list"},{cwd:${JSON.stringify(first)}}));
 if (!listA.includes("ALPHA") || listA.includes("BETA")) throw new Error("Rule list crossed runtimes");
 const contentB = JSON.stringify(await readB.execute({path:"rule://collision"},{cwd:${JSON.stringify(second)}}));
 if (!contentA.includes("ALPHA content") || contentA.includes("BETA content") || !contentB.includes("BETA content")) throw new Error("Rule content crossed runtimes: " + contentA + " / " + contentB);
 console.log("isolated");
} finally { await Promise.all([a.stop(), b.stop()]); }`;
	const child = Bun.spawn([process.execPath, "-e", source], {
		env: {
			PATH: process.env.PATH,
			HOME: `${first}/home`,
			TERM: "dumb",
			LOGICIAN_MCP: "0",
			LOGICIAN_HOOKS: "0",
			LOGICIAN_TRUST: "never",
			LOGICIAN_PERSIST_CONFIG: "0",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const deadline = setTimeout(() => child.kill("SIGKILL"), 4000);
	try {
		const status = await child.exited;
		const error = await new Response(child.stderr).text();
		expect(error).toBe("");
		expect(status).toBe(0);
		expect(await new Response(child.stdout).text()).toContain("isolated");
	} finally {
		clearTimeout(deadline);
		child.kill();
		rmSync(first, { recursive: true, force: true });
		rmSync(second, { recursive: true, force: true });
	}
}, 5000);
