import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

for (const crash of [false, true]) {
	test(crash
		? "HTTP goals recover in a new process after SIGKILL with admitted attempts preserved"
		: "configured HTTP provider goals recover after interruption and disk restore with canonical evidence", async () => {
		const directory = await mkdtemp(path.join(tmpdir(), "logician-goal-http-"));
		const blocked = Promise.withResolvers<void>();
		let tasks = 0;
		let evaluations = 0;
		let checkpointReachedProvider = false;
		let finalEvidenceVerified = false;
		let blockedRequestAborted = false;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async request => {
				const url = new URL(request.url);
				if (url.pathname === "/gate")
					return Response.json({ waiting: tasks === 3 });
				if (request.method !== "POST") return Response.json({ n_ctx: 128000 });
				const payload = (await request.json()) as {
					stream?: boolean;
					messages?: Array<{ role: string; content: unknown }>;
				};
				if (url.pathname.endsWith("tokenize"))
					return Response.json({ tokens: [1] });
				const messages = payload.messages ?? [];
				const evaluator = JSON.stringify(messages[0]?.content).includes(
					"You are a goal evaluator.",
				);
				let content: string | null = null;
				let actions:
					| Array<{ name: string; args: Record<string, string> }>
					| undefined;
				if (evaluator) {
					evaluations++;
					if (evaluations === 1)
						content =
							"NO: phase-one is saved; phase-two must still be written and both files verified.";
					else {
						const input = JSON.parse(String(messages.at(-1)?.content)) as {
							evidence: string;
						};
						const evidence = input.evidence.split("\n").flatMap(line => {
							try {
								return [
									JSON.parse(line) as {
										role?: string;
										content?: unknown;
										toolCallId?: string;
									},
								];
							} catch {
								return [];
							}
						});
						finalEvidenceVerified =
							evidence.some(
								record =>
									record.role === "tool" &&
									record.toolCallId === "task-4-0" &&
									record.content === "phase-one",
							) &&
							evidence.some(
								record =>
									record.role === "tool" &&
									record.toolCallId === "task-4-1" &&
									record.content === "phase-two",
							);
						content = finalEvidenceVerified
							? "YES: both file tool results are present"
							: "NO: missing canonical evidence";
					}
				} else {
					tasks++;
					if (tasks === 1)
						actions = [
							{
								name: "checkpoint_write",
								args: { path: "phase-one.txt", content: "phase-one" },
							},
						];
					else if (tasks === 2) content = "Phase one saved; phase two remains.";
					else if (tasks === 3)
						return new Promise<Response>(resolve => {
							blocked.resolve();
							const aborted = () => {
								blockedRequestAborted = true;
								resolve(new Response(null, { status: 499 }));
							};
							if (request.signal.aborted) aborted();
							else
								request.signal.addEventListener("abort", aborted, {
									once: true,
								});
						});
					else if (tasks === 4) {
						const prompt = JSON.stringify(messages.at(-1)?.content);
						checkpointReachedProvider =
							prompt.includes("Historical checkpoint") &&
							prompt.includes("phase-two must still be written");
						actions = [
							{ name: "checkpoint_read", args: { path: "phase-one.txt" } },
							{
								name: "checkpoint_write",
								args: { path: "phase-two.txt", content: "phase-two" },
							},
						];
					} else content = "Both files verified.";
				}
				const toolCalls = actions?.map((action, index) => ({
					id: `task-${tasks}-${index}`,
					type: "function",
					function: {
						name: action.name,
						arguments: JSON.stringify(action.args),
					},
				}));
				const finish = toolCalls ? "tool_calls" : "stop";
				const choice = {
					index: 0,
					message: {
						role: "assistant",
						content,
						...(toolCalls ? { tool_calls: toolCalls } : {}),
					},
					finish_reason: finish,
				};
				if (!payload.stream)
					return Response.json({
						id: "goal-eval",
						model: "goal-http",
						choices: [choice],
					});
				const chunk = {
					id: "goal-task",
					model: "goal-http",
					choices: [
						{
							index: 0,
							delta: {
								role: "assistant",
								content,
								...(toolCalls
									? {
											tool_calls: toolCalls.map((call, index) => ({
												...call,
												index,
											})),
										}
									: {}),
							},
							finish_reason: null,
						},
					],
				};
				const end = {
					id: "goal-task",
					model: "goal-http",
					choices: [{ index: 0, delta: {}, finish_reason: finish }],
				};
				return new Response(
					`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`,
					{ headers: { "Content-Type": "text/event-stream" } },
				);
			},
		});
		let child: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
		let deadline: ReturnType<typeof setTimeout> | undefined;
		try {
			const entry = path.join(directory, "runner.ts");
			const runtimeModule = path.resolve(
				import.meta.dirname,
				"../../application/agent-runtime.ts",
			);
			await writeFile(
				entry,
				`
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { AgentRuntime } from ${JSON.stringify(runtimeModule)};
const cwd = ${JSON.stringify(directory)};
const baseUrl = "http://127.0.0.1:${server.port}";
const options = { cwd, baseUrl, model:"goal-http", executionProfile:"minimal", runtimeHooksEnabled:false, autoStartMcp:false, maxIterations:5,
 contextWindowTokens:128000, compaction:{enabled:false}, autoRetryEnabled:false, todoEnabled:false, reasoner:"none", inferenceMode:"none",
 permissions:{mode:"acceptAll"}, lsp:{enabled:false}, repositoryMap:{enabled:false}, graphicianEnabled:false, fffgrepEnabled:false,
 memoriam:{mode:"off"}, legroom:{mode:"off"},
 tools:[{name:"checkpoint_write",description:"Write fixture",parameters:{type:"object",properties:{path:{type:"string"},content:{type:"string"}},required:["path","content"]},execute:async args=>{await writeFile(path.join(cwd,args.path),args.content);return args.content;}},
 {name:"checkpoint_read",description:"Read fixture",parameters:{type:"object",properties:{path:{type:"string"}},required:["path"]},execute:async args=>await readFile(path.join(cwd,args.path),"utf8")}] };
async function until(check) { const end=Date.now()+5000; while(!(await check())){if(Date.now()>end)throw new Error("Recovery stage timed out");await Bun.sleep(5);} }
let runtime = new AgentRuntime(options);
try {
 if (process.argv[2] !== "resume") {
 runtime.useConversationSession("recovery-session"); await runtime.init();
 runtime.sendSlash("/goal create phase-one.txt and phase-two.txt with matching contents and verify both or stop after 5 turns");
 await until(async()=> (await (await fetch(baseUrl+"/gate")).json()).waiting);
 if (${crash}) await new Promise(()=>{});
 await runtime.cancel(); await runtime.goals.flush();
 assert.equal(runtime.goals.tracker.getState()?.status,"paused");
 assert.equal(runtime.goals.tracker.getState()?.turnCount,2);
 assert.equal(await readFile(path.join(cwd,"phase-one.txt"),"utf8"),"phase-one");
 await runtime.stop();
 runtime = new AgentRuntime(options);
 }
 runtime.useConversationSession("recovery-session");
 await runtime.goals.command("/goal status");
 assert.equal(runtime.goals.tracker.getState()?.status,"paused");
 assert.equal(runtime.goals.tracker.getState()?.lastEvaluatedTurn,1);
 assert.equal(runtime.goals.tracker.getState()?.turnCount,2);
 assert.equal(runtime.goals.tracker.getState()?.maxTurns,5);
 await runtime.init();
 assert.equal(runtime.goals.isRunning(),false);
 runtime.sendSlash("/goal resume");
 await until(()=>runtime.goals.tracker.getState()?.status==="achieved");
 await runtime.goals.wait(); await runtime.goals.flush();
 assert.equal(runtime.goals.tracker.getState()?.turnCount,3);
 assert.equal(runtime.isActive(),false);
 console.log(JSON.stringify({status:"achieved",turns:3}));
} finally { await runtime.stop(); }
`,
			);
			const spawnWorker = (resume = false) =>
				Bun.spawn(
					[process.execPath, "run", entry, ...(resume ? ["resume"] : [])],
					{
						cwd: directory,
						env: {
							PATH: process.env.PATH,
							HOME: path.join(directory, "home"),
							TMPDIR: directory,
							TERM: "dumb",
							LOGICIAN_MCP: "0",
							LOGICIAN_HOOKS: "0",
							LOGICIAN_TRUST: "never",
							LOGICIAN_PERSIST_CONFIG: "0",
						},
						stdin: "ignore",
						stdout: "pipe",
						stderr: "pipe",
					},
				);
			child = spawnWorker();
			deadline = setTimeout(() => child?.kill("SIGKILL"), 15000);
			if (crash) {
				const stopped = Promise.all([
					child.exited,
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
				]);
				await Promise.race([
					blocked.promise,
					stopped.then(result => {
						throw new Error(
							`Worker exited before crash gate: ${JSON.stringify(result)}`,
						);
					}),
				]);
				const goalDirectory = path.join(directory, ".logician", "goals");
				const [snapshot] = await readdir(goalDirectory);
				assert.ok(snapshot);
				const saved = JSON.parse(
					await readFile(path.join(goalDirectory, snapshot), "utf8"),
				);
				assert.equal(saved.status, "active");
				assert.equal(saved.turnCount, 2);
				assert.equal(saved.lastEvaluatedTurn, 1);
				child.kill("SIGKILL");
				const [exit] = await stopped;
				assert.notEqual(exit, 0);
				child = spawnWorker(true);
			}
			const [exit, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			assert.equal(exit, 0, stderr);
			assert.deepEqual(JSON.parse(stdout.trim()), {
				status: "achieved",
				turns: 3,
			});
			assert.equal(tasks, 5);
			assert.equal(evaluations, 2);
			assert.equal(checkpointReachedProvider, true);
			assert.equal(finalEvidenceVerified, true);
			assert.equal(blockedRequestAborted, true);
			const goalDirectory = path.join(directory, ".logician", "goals");
			const snapshots = await readdir(goalDirectory);
			assert.equal(snapshots.length, 1);
			const saved = JSON.parse(
				await readFile(
					path.join(goalDirectory, snapshots[0] as string),
					"utf8",
				),
			) as { status: string; turnCount: number; condition: string };
			assert.equal(saved.status, "achieved");
			assert.equal(saved.turnCount, 3);
			assert.equal(
				saved.condition,
				"create phase-one.txt and phase-two.txt with matching contents and verify both",
			);
			assert.equal(
				await readFile(path.join(directory, "phase-one.txt"), "utf8"),
				"phase-one",
			);
			assert.equal(
				await readFile(path.join(directory, "phase-two.txt"), "utf8"),
				"phase-two",
			);
		} finally {
			if (deadline) clearTimeout(deadline);
			if (child) {
				child.kill("SIGKILL");
				await child.exited;
			}
			server.stop(true);
			await rm(directory, { recursive: true, force: true });
		}
	}, 20000);
}
