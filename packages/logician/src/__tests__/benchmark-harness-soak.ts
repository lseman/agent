import { createHash } from "node:crypto";
import {
	appendFile,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	captureSoakProvenance,
	fingerprintSources,
} from "./support/soak-provenance.ts";
import {
	diskUsage,
	latencySummary,
	SoakResources,
} from "./support/soak-resources.ts";

const worker = process.argv[2] === "--worker";
const options = worker ? process.argv.slice(3) : process.argv.slice(2);
const directory = worker
	? options.shift()
	: await mkdtemp(path.join(tmpdir(), "logician-harness-soak-"));
if (!directory) throw new Error("Missing soak directory");
const turns = Number(options[0] ?? 120);
const delayMs = Number(options[1] ?? 250);
const maintenanceEvery = Number(options[2] ?? 0);
const workload = options[3] ?? "baseline";
if (
	!Number.isSafeInteger(turns) ||
	turns < 2 ||
	turns > 1000 ||
	!Number.isSafeInteger(delayMs) ||
	delayMs < 0 ||
	delayMs > 10000 ||
	!Number.isSafeInteger(maintenanceEvery) ||
	maintenanceEvery < 0 ||
	maintenanceEvery > turns ||
	!["baseline", "mixed"].includes(workload)
)
	throw new Error(
		"Usage: benchmark-harness-soak.ts [turns:2..1000] [provider-delay-ms:0..10000] [compact-and-restore-every:0..turns] [baseline|mixed]",
	);

if (!worker) {
	await mkdir(path.join(directory, "scratch"), { recursive: true });
	const child = Bun.spawn(
		[
			process.execPath,
			"run",
			import.meta.filename,
			"--worker",
			directory,
			String(turns),
			String(delayMs),
			String(maintenanceEvery),
			workload,
		],
		{
			cwd: directory,
			env: {
				PATH: process.env.PATH,
				HOME: path.join(directory, "home"),
				TERM: "dumb",
				LOGICIAN_MCP: "0",
				LOGICIAN_HOOKS: "0",
				LOGICIAN_TRUST: "never",
				LOGICIAN_PERSIST_CONFIG: "0",
				TMPDIR: path.join(directory, "scratch"),
			},
			stdin: "ignore",
			stdout: "inherit",
			stderr: "inherit",
		},
	);
	const timeout = setTimeout(
		() => child.kill("SIGKILL"),
		turns * (delayMs * 3 + 2000) + 30000,
	);
	try {
		process.exitCode = await child.exited;
	} finally {
		clearTimeout(timeout);
	}
} else {
	const sourceRoot = path.resolve(import.meta.dirname, "../../../..");
	const provenance = await captureSoakProvenance(sourceRoot);
	await writeFile(
		path.join(directory, "source-manifest.json"),
		`${JSON.stringify(provenance.source, null, 2)}\n`,
	);
	const { AgentRuntime } = await import("../application/agent-runtime.ts");
	await mkdir(directory, { recursive: true });
	const journal = path.join(directory, "verified-steps.jsonl");
	let step = 0;
	let requests = 0;
	let maxRequestCharacters = 0;
	let compactions = 0;
	const recoveries: Array<{
		step: number;
		historyHash: string;
		messages: number;
		tokensSaved: number;
		durationMs: number;
		providerVerified: boolean;
	}> = [];
	let pendingRecovery: (typeof recoveries)[number] | undefined;
	const resources =
		workload === "mixed" ? new SoakResources(directory) : undefined;
	const turnLatencies: number[] = [];
	const completed = new Set<number>();
	const toolFailures: Array<{ step: number; tool: string; result: string }> =
		[];
	const samples: Array<{
		step: number;
		rss: number;
		heapUsed: number;
		external: number;
		fileDescriptors: number | null;
		elapsedMs: number;
		historyMessages: number;
		historyCharacters: number;
		disk: { bytes: number; files: number };
		resources: ReturnType<SoakResources["snapshot"]> | null;
	}> = [];
	async function descriptors() {
		try {
			return (await readdir("/proc/self/fd")).length;
		} catch {
			return null;
		}
	}
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async request => {
			const url = new URL(request.url);
			if (request.method !== "POST") return Response.json({ n_ctx: 32768 });
			const payload = (await request.json()) as {
				stream?: boolean;
				content?: unknown;
				messages?: unknown[];
			};
			if (url.pathname.endsWith("tokenize"))
				return Response.json({
					tokens: Array.from(
						{ length: Math.ceil(String(payload.content ?? "").length / 4) },
						() => 1,
					),
				});
			requests++;
			const serialized = JSON.stringify(payload.messages ?? []);
			maxRequestCharacters = Math.max(maxRequestCharacters, serialized.length);
			if (!serialized.includes(`Perform harness soak step ${step}.`))
				throw new Error(`Current request lost at step ${step}`);
			if (pendingRecovery) {
				if (!serialized.includes(`Verified step ${pendingRecovery.step}.`))
					throw new Error(
						`Restored evidence missing after step ${pendingRecovery.step}`,
					);
				pendingRecovery.providerVerified = true;
				pendingRecovery = undefined;
			}
			await Bun.sleep(delayMs);
			const toolCalls = completed.has(step)
				? undefined
				: [
						{
							id: `soak-${step}`,
							type: "function",
							function: {
								name: "soak_step",
								arguments: JSON.stringify({ step }),
							},
						},
					];
			const content = toolCalls ? null : `Verified step ${step}.`;
			const reason = toolCalls ? "tool_calls" : "stop";
			if (!payload.stream)
				return Response.json({
					model: "scripted-soak",
					choices: [
						{
							index: 0,
							message: {
								role: "assistant",
								content,
								...(toolCalls ? { tool_calls: toolCalls } : {}),
							},
							finish_reason: reason,
						},
					],
				});
			const chunk = {
				id: `response-${requests}`,
				model: "scripted-soak",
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
				id: `response-${requests}`,
				model: "scripted-soak",
				choices: [{ index: 0, delta: {}, finish_reason: reason }],
			};
			return new Response(
				`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`,
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		},
	});
	const runtimeOptions: ConstructorParameters<typeof AgentRuntime>[0] = {
		cwd: directory,
		baseUrl: `http://127.0.0.1:${server.port}`,
		model: "scripted-soak",
		systemPrompt:
			"Scripted reliability fixture. Execute the requested soak step once and report its verified result.",
		contextWindowTokens: 32768,
		maxIterations: 5,
		executionProfile: "minimal",
		runtimeHooksEnabled: false,
		autoStartMcp: false,
		todoEnabled: false,
		postEditDiagnostics: false,
		compaction: { enabled: true, mode: "shake", keepRecentTokens: 1000 },
		autoRetryEnabled: false,
		inferenceMode: "none",
		permissions: { mode: "acceptAll" },
		lsp: { enabled: false },
		repositoryMap: { enabled: false },
		graphicianEnabled: false,
		fffgrepEnabled: false,
		legroom: { mode: "off" },
		eventStream: { historyCapacity: 64 },
		tools: [
			{
				name: "soak_step",
				description: "Record one verified soak step",
				parameters: {
					type: "object",
					properties: { step: { type: "integer" } },
					required: ["step"],
				},
				execute: async args => {
					if (args.step !== step || completed.has(step))
						throw new Error("Duplicate or incorrect tool step");
					await resources?.exercise(step);
					const evidence = Array.from({ length: 128 }, (_, index) =>
						createHash("sha256").update(`${step}:${index}`).digest("hex"),
					).join("");
					await appendFile(
						journal,
						`${JSON.stringify({ step, evidenceHash: createHash("sha256").update(evidence).digest("hex") })}\n`,
					);
					completed.add(step);
					return `VERIFIED STEP ${step}\n${evidence}`;
				},
			},
		],
	};
	const createRuntime = () => {
		const instance = new AgentRuntime(runtimeOptions);
		instance.events.subscribe(({ event }) => {
			if (event.type === "compaction") compactions++;
			if (
				event.type === "tool_execution_end" &&
				event.isError &&
				toolFailures.length < 16
			) {
				toolFailures.push({
					step,
					tool: event.toolName,
					result: String(event.result).slice(0, 2000),
				});
			}
		});
		return instance;
	};
	let runtime = createRuntime();
	const lag: number[] = [];
	let observedTicks = 0;
	let maxLag = 0;
	let lastTick = performance.now();
	const ticker = setInterval(() => {
		const now = performance.now();
		const delay = Math.max(0, now - lastTick - 20);
		maxLag = Math.max(maxLag, delay);
		observedTicks++;
		if (lag.length < 100000) lag.push(delay);
		lastTick = now;
	}, 20);
	const startedAt = new Date().toISOString();
	const start = performance.now();
	let failure: string | undefined;
	let stopDurationMs = 0;
	try {
		await runtime.init();
		console.log(
			`Soak started: ${turns} turns, ${delayMs} ms scripted provider delay; artifacts ${directory}`,
		);
		for (step = 1; step <= turns; step++) {
			const turnStarted = performance.now();
			await runtime.sendMessage(
				`Perform harness soak step ${step}. Use soak_step exactly once and verify its result.`,
			);
			turnLatencies.push(performance.now() - turnStarted);
			if (
				!completed.has(step) ||
				runtime.getRunOutcome()?.status !== "completed" ||
				runtime.isActive()
			)
				throw new Error(`Invalid terminal state at step ${step}`);
			if (resources && step % 40 === 0)
				await resources.cancelProcess(runtime, step);
			if (
				maintenanceEvery > 0 &&
				step % maintenanceEvery === 0 &&
				step < turns
			) {
				const maintenanceStarted = performance.now();
				const compacted = await runtime.compact("shake");
				if (!compacted)
					throw new Error(`No live session to compact at step ${step}`);
				const serialized = JSON.stringify(
					runtime.getMessages().filter(message => message.role !== "system"),
				);
				const historyPath = path.join(directory, `history-${step}.json`);
				await writeFile(historyPath, serialized);
				await runtime.stop();
				runtime = createRuntime();
				await runtime.init();
				const history = JSON.parse(await readFile(historyPath, "utf8"));
				const restored = runtime.restoreHistory(history);
				if (
					!restored ||
					JSON.stringify(
						runtime.getMessages().filter(message => message.role !== "system"),
					) !== serialized
				)
					throw new Error(`Disk history restore differs at step ${step}`);
				pendingRecovery = {
					step,
					historyHash: createHash("sha256").update(serialized).digest("hex"),
					messages: history.length,
					tokensSaved: compacted.tokensSaved,
					durationMs: performance.now() - maintenanceStarted,
					providerVerified: false,
				};
				recoveries.push(pendingRecovery);
			}
			if (step === 1 || step % 10 === 0 || step === turns) {
				const memory = process.memoryUsage();
				samples.push({
					step,
					rss: memory.rss,
					heapUsed: memory.heapUsed,
					external: memory.external,
					fileDescriptors: await descriptors(),
					elapsedMs: performance.now() - start,
					historyMessages: runtime.getMessages().length,
					historyCharacters: JSON.stringify(runtime.getMessages()).length,
					disk: await diskUsage(directory),
					resources: resources?.snapshot() ?? null,
				});
				console.log(
					`Verified ${step}/${turns}; heap ${(memory.heapUsed / 1048576).toFixed(1)} MiB; requests ${requests}`,
				);
			}
		}
	} catch (error) {
		failure = error instanceof Error ? error.message : String(error);
	} finally {
		clearInterval(ticker);
		const stopStarted = performance.now();
		await runtime.stop();
		await resources?.close();
		server.stop(true);
		stopDurationMs = performance.now() - stopStarted;
	}
	const quiescence = [];
	for (const waitMs of [0, 250, 750]) {
		if (waitMs) await Bun.sleep(waitMs);
		quiescence.push({
			elapsedMs: performance.now() - start,
			...process.memoryUsage(),
			fileDescriptors: await descriptors(),
			forcedGc: false,
		});
	}
	Bun.gc(true);
	await Bun.sleep(50);
	quiescence.push({
		elapsedMs: performance.now() - start,
		...process.memoryUsage(),
		fileDescriptors: await descriptors(),
		forcedGc: true,
	});
	const records = (await readFile(journal, "utf8").catch(() => ""))
		.trim()
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line) as { step: number });
	if (
		records.length !== turns ||
		records.some((record, index) => record.step !== index + 1)
	)
		failure ??= "Journal does not match expected steps";
	if (
		pendingRecovery ||
		recoveries.some(recovery => !recovery.providerVerified)
	)
		failure ??= "Restored history never reached the provider";
	if (
		recoveries.length &&
		!recoveries.some(recovery => recovery.tokensSaved > 0)
	)
		failure ??= "Recovery mode did not exercise any token-reducing compaction";
	const sortedLag = lag.sort((a, b) => a - b);
	const durationMs = Math.round(performance.now() - start);
	const sourceAtEnd = await fingerprintSources(sourceRoot);
	const unchangedAtEnd = sourceAtEnd.sha256 === provenance.source.sha256;
	if (!unchangedAtEnd)
		failure ??= "Workspace sources differ between soak start and end";
	const report = {
		kind: "scripted-http-harness-soak",
		provenance: {
			git: provenance.git,
			runtime: provenance.runtime,
			source: {
				startSha256: provenance.source.sha256,
				endSha256: sourceAtEnd.sha256,
				files: provenance.source.files.length,
				unchangedAtEnd,
				manifest: "source-manifest.json",
				coverage:
					"Package src text sources and package/root manifests; excludes symlinks, native artifacts, external dependency contents, and non-src assets",
			},
		},
		runtimeOptions: {
			...runtimeOptions,
			cwd: "<isolated workspace>",
			baseUrl: "<loopback scripted HTTP provider>",
			tools: runtimeOptions.tools?.map(tool => ({
				name: tool.name,
				parameters: tool.parameters,
			})),
		},
		startedAt,
		durationMs,
		stopDurationMs,
		quiescence,
		turns,
		delayMs,
		maintenanceEvery,
		workload,
		recoveries,
		requests,
		verifiedSteps: completed.size,
		toolFailures,
		compactions,
		maxRequestCharacters,
		eventLoopLagMs: {
			p95: sortedLag[Math.floor(sortedLag.length * 0.95)] ?? 0,
			max: maxLag,
			observedTicks,
			sampledTicks: lag.length,
		},
		turnLatencyMs: latencySummary(turnLatencies),
		resourceWorkload: resources?.report() ?? null,
		samples,
		finalFileDescriptors: await descriptors(),
		passed: !failure,
		...(failure ? { failure } : {}),
	};
	const reportPath = path.join(directory, "soak-report.json");
	await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
	console.log(
		`Soak ${report.passed ? "passed" : "failed"}: ${report.verifiedSteps}/${turns}; report ${reportPath}`,
	);
	if (failure) {
		console.error(failure);
		process.exitCode = 1;
	}
}
