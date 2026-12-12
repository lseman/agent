import { expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import type {
	AgentConfig,
	AgentEvent,
	LLMBackend,
	LLMResponse,
	Tool,
} from "../../../engine/index.ts";
import { runDelegatedAgent } from "../../../features/delegation/runtime.ts";

const noop: Tool = {
	name: "noop",
	description: "No operation",
	readOnly: true,
	parameters: { type: "object", properties: {} },
	execute: async () => "ok",
};
const base: AgentConfig = {
	baseUrl: "http://fake",
	model: "fake",
	runtimeHooksEnabled: false,
	autoRetryEnabled: false,
	executionProfile: "minimal",
};
const done = (): LLMResponse => ({
	content: "Done",
	stopReason: "stop",
	toolCalls: [],
});
function scripted(
	responders: Array<(messages: Record<string, unknown>[]) => LLMResponse>,
) {
	let calls = 0;
	const backend: LLMBackend = {
		model: "fake",
		withModel: () => backend,
		remote: async () => ({ summary: "unused", preserveData: {} }),
		generate: async messages => {
			calls++;
			const respond = responders.shift();
			if (!respond) throw new Error("Unexpected provider call");
			return respond(messages);
		},
	};
	return { backend, calls: () => calls };
}

test("text requirements reach the child without fabricated verification attempts", async () => {
	const source = scripted([
		messages => {
			const text = JSON.stringify(messages);
			expect(text).toContain("JSON report");
			expect(text).toContain("Include source paths");
			return done();
		},
	]);
	const result = await runDelegatedAgent({
		task: "Inspect the implementation",
		config: base,
		tools: [noop],
		backend: source.backend,
		maxIterations: 5,
		contract: {
			expectedOutput: "JSON report",
			successCriteria: ["Include source paths"],
			maxValidationRetries: 2,
		},
		onEvent: () => {},
	});
	expect(source.calls()).toBe(1);
	expect(result.validationAttempts).toBe(0);
	expect(result.acceptance).toEqual({ status: "not-required" });
});

for (const profile of ["minimal", "autonomous"] as const) {
	test(`host verification rejects false completion under ${profile}`, async () => {
		const root = mkdtempSync("/tmp/logician-delegated-verify-");
		const command = "printf check >> checks; test -f verified";
		try {
			const source = scripted([done]);
			const result = await runDelegatedAgent({
				task: "Produce the verified file",
				config: {
					...base,
					executionProfile: profile,
					cwd: root,
					acceptance: { verify: [{ id: "marker", command }] },
				},
				tools: [noop],
				backend: source.backend,
				maxIterations: 5,
				contract: { successCriteria: ["File exists"], maxValidationRetries: 0 },
				onEvent: () => {},
			});
			expect(result.status).toBe("failed");
			expect(result.validationAttempts).toBe(1);
			expect(result.acceptance).toMatchObject({
				status: "failed",
				verification: [{ command, result: "failed" }],
			});
			expect(readFileSync(`${root}/checks`, "utf8")).toBe("check");
			expect(existsSync(`${root}/verified`)).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
}

test("failed host verification retries with evidence and preserves shared tool accounting", async () => {
	const root = mkdtempSync("/tmp/logician-delegated-repair-");
	const command = "printf check >> checks; test -f verified";
	const events: AgentEvent[] = [];
	const fix: Tool = {
		name: "fix",
		description: "Repair fixture",
		parameters: { type: "object", properties: {} },
		execute: async () => {
			writeFileSync(`${root}/verified`, "fixed");
			return "repaired";
		},
	};
	const source = scripted([
		done,
		messages => {
			const text = JSON.stringify(messages);
			expect(text).toContain("Original task");
			expect(text).toContain("Host verification failed");
			expect(text).toContain(command);
			return {
				content: "",
				stopReason: "stop",
				toolCalls: [{ id: "fix", name: "fix", arguments: "{}" }],
			};
		},
		done,
	]);
	try {
		const result = await runDelegatedAgent({
			task: "Original task: produce the file",
			config: {
				...base,
				cwd: root,
				acceptance: { verify: [{ id: "marker", command }] },
			},
			tools: [fix],
			backend: source.backend,
			maxIterations: 5,
			contract: { maxValidationRetries: 1 },
			onEvent: event => events.push(event),
		});
		expect(result.status).toBe("completed");
		expect(result.validationAttempts).toBe(2);
		expect(result.acceptance).toMatchObject({
			status: "passed",
			verification: [{ command, result: "passed" }],
		});
		expect(result.toolCalls).toBe(1);
		expect(readFileSync(`${root}/checks`, "utf8")).toBe("checkcheck");
		expect(
			events
				.filter(event => event.type === "acceptance_complete")
				.map(event => event.status),
		).toEqual(["failed", "passed"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("passing verification does not promote an exhausted child run to completed", async () => {
	const root = mkdtempSync("/tmp/logician-delegated-limit-");
	const fix: Tool = {
		name: "fix",
		description: "Write marker",
		parameters: { type: "object", properties: {} },
		execute: async () => {
			writeFileSync(`${root}/verified`, "fixed");
			return "repaired";
		},
	};
	const source = scripted([
		() => ({
			content: "",
			stopReason: "stop",
			toolCalls: [{ id: "fix", name: "fix", arguments: "{}" }],
		}),
	]);
	try {
		const result = await runDelegatedAgent({
			task: "Produce the file",
			config: {
				...base,
				cwd: root,
				acceptance: { verify: [{ id: "marker", command: "test -f verified" }] },
			},
			tools: [fix],
			backend: source.backend,
			maxIterations: 1,
			onEvent: () => {},
		});
		expect(result.acceptance?.status).toBe("passed");
		expect(result.status).toBe("failed");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("whole-task deadline includes host verification and preserves cancellation", async () => {
	const root = mkdtempSync("/tmp/logician-delegated-check-deadline-");
	const source = scripted([done]);
	try {
		const result = await runDelegatedAgent({
			task: "Check fixture",
			config: {
				...base,
				cwd: root,
				acceptance: {
					verify: [
						{ id: "slow", command: "echo $$ > verification-pid; sleep 60" },
					],
				},
			},
			tools: [noop],
			backend: source.backend,
			maxIterations: 5,
			budget: { timeoutMs: 300 },
			contract: { maxValidationRetries: 2 },
			onEvent: () => {},
		});
		expect(result.status).toBe("cancelled");
		expect(result.validationAttempts).toBe(1);
		expect(result.acceptance).toMatchObject({
			status: "failed",
			verification: [{ result: "failed", summary: "Aborted" }],
		});
		expect(source.calls()).toBe(1);
		const pid = Number(readFileSync(`${root}/verification-pid`, "utf8").trim());
		expect(() => process.kill(pid, 0)).toThrow();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
