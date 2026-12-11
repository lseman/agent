import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	type ArtifactManager,
	createSessionArtifactManager,
} from "../../resources/artifact-manager.ts";
import { prepareBashOutput } from "../../tools/bash/output.ts";
import { createBashTool } from "../../tools/bash.ts";
import {
	MAX_FULL_TEXT_BYTES,
	MAX_PENDING_CAPTURE_BYTES,
	OutputAccumulator,
} from "../../utilities/truncate.ts";

let artifacts: ArtifactManager | undefined;

test("output accumulator rejects limits that disable its memory bound", () => {
	for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
		expect(() => new OutputAccumulator({ maxBytes: invalid })).toThrow();
		expect(() => new OutputAccumulator({ maxLines: invalid })).toThrow();
	}
});

test("fast multi-megabyte commands drain to disk without overflowing capture queues", async () => {
	artifacts = undefined;
	const result = await createBashTool(artifacts).execute(
		{ command: "head -c 4194304 /dev/zero" },
		{ cwd: process.cwd() },
	);
	if (typeof result === "string") throw new Error("Expected tool result");
	const capture = result.details?.fullOutputPath;
	try {
		expect(result.isError).toBe(false);
		expect(result.details?.status).toBe("completed");
		expect(Buffer.byteLength(result.content)).toBeLessThan(52 * 1024);
		if (typeof capture !== "string") throw new Error("Expected full capture");
		expect(readFileSync(capture).length).toBe(4194304);
	} finally {
		if (typeof capture === "string") rmSync(capture, { force: true });
	}
});

test("capture errors arriving before close are reported without an unhandled event", async () => {
	const output = new OutputAccumulator({
		maxBytes: 1,
		tempFilePrefix: "missing-directory/capture",
	});
	output.append(Buffer.from("capture"));
	output.finish();
	await new Promise(resolve => setTimeout(resolve, 20));
	await expect(output.closeTempFile()).rejects.toThrow();
});

test("large captures bypass full-text loading and are copied intact to artifacts", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "logician-large-capture-"));
	const output = new OutputAccumulator({ maxBytes: 8 });
	artifacts = undefined;
	artifacts = createSessionArtifactManager({ cwd: root, sessionId: "bounded" });
	let capture: string | undefined;
	try {
		output.append(Buffer.from("first\nlast\n"));
		output.finish();
		await output.closeTempFile();
		capture = output.snapshot().fullOutputPath;
		if (!capture) throw new Error("Expected capture");
		// Also exercises the file-size guard independently of capture accounting.
		const original = "x".repeat(MAX_FULL_TEXT_BYTES + 1);
		writeFileSync(capture, original);
		expect(await output.getFullText()).toBeUndefined();
		const result = await prepareBashOutput(
			output,
			"printf fixture",
			0,
			null,
			artifacts,
		);
		expect(result.text).toContain("local://0");
		const artifact = await artifacts.getPath("0");
		if (!artifact) throw new Error("Expected artifact");
		expect(readFileSync(artifact, "utf8")).toBe(original);
	} finally {
		if (capture) rmSync(capture, { force: true });
		artifacts = undefined;
		rmSync(root, { recursive: true, force: true });
	}
});

test("capture queue overflow fails explicitly while retaining a bounded preview", async () => {
	const output = new OutputAccumulator({ maxBytes: 16 });
	output.append(Buffer.alloc(MAX_PENDING_CAPTURE_BYTES + 1, 120));
	output.finish();
	const capture = output.snapshot().fullOutputPath;
	try {
		await expect(output.closeTempFile()).rejects.toThrow(
			"full output is incomplete",
		);
		expect(output.snapshot().truncation.outputBytes).toBeLessThanOrEqual(16);
		expect(await output.getFullText()).toBeUndefined();
	} finally {
		// Wait for createWriteStream's asynchronous open/destroy to finish.
		await new Promise(resolve => setTimeout(resolve, 20));
		if (capture) rmSync(capture, { force: true });
	}
});

test("artifact quota exhaustion reports the limit and preserves the captured output", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "logician-artifact-limit-"));
	const output = new OutputAccumulator({ maxLines: 1 });
	artifacts = undefined;
	artifacts = createSessionArtifactManager({
		cwd: root,
		sessionId: "quota",
		limits: { maxBytes: 8, maxFiles: 10 },
	});
	try {
		output.append(Buffer.from("first\nsecond\nlast\n"));
		output.finish();
		const result = await prepareBashOutput(
			output,
			"printf fixture",
			0,
			null,
			artifacts,
		);
		expect(result.text).toContain("Artifact retention failed");
		expect(result.details?.retentionError).toContain("quota");
		const capture = result.details?.fullOutputPath;
		if (!capture) throw new Error("Expected capture fallback");
		expect(readFileSync(capture, "utf8")).toBe("first\nsecond\nlast\n");
	} finally {
		await output.removeTempFile();
		artifacts = undefined;
		rmSync(root, { recursive: true, force: true });
	}
});

test("bash returns a failed tool result when asynchronous output preparation rejects", () => {
	const bashPath = path.resolve(import.meta.dirname, "../../tools/bash.ts");
	const capturePath = path.resolve(
		import.meta.dirname,
		"../../utilities/truncate.ts",
	);
	const child = spawnSync(
		process.execPath,
		[
			"-e",
			`import { createBashTool } from ${JSON.stringify(bashPath)};
import { OutputAccumulator } from ${JSON.stringify(capturePath)};
OutputAccumulator.prototype.closeTempFile = async function () {
 throw new Error('fixture capture failure');
};
const result = await createBashTool().execute({ command: 'printf captured' }, { cwd: process.cwd() });
console.log(JSON.stringify(result));`,
		],
		{ encoding: "utf8", timeout: 3000 },
	);
	expect(child.error).toBeUndefined();
	expect(child.status).toBe(0);
	const result = JSON.parse(child.stdout.trim());
	expect(result.isError).toBe(true);
	expect(result.details.status).toBe("failed");
	expect(result.details.exitCode).toBe(0);
	expect(result.content).toContain("fixture capture failure");
});

test("failed artifact retention preserves truncated output and its full capture", async () => {
	const root = mkdtempSync(
		path.join(tmpdir(), "logician-bash-artifact-failure-"),
	);
	const output = new OutputAccumulator({ maxLines: 2 });
	let capture: string | undefined;
	let commandCapture: string | undefined;
	artifacts = undefined;
	artifacts = createSessionArtifactManager({ cwd: root, sessionId: "test" });
	// A real filesystem error when the artifact manager tries to create its directory.
	writeFileSync(path.join(root, ".logician"), "not a directory");
	try {
		output.append(Buffer.from("first\nsecond\nlast\n"));
		output.finish();
		capture = output.snapshot().fullOutputPath;
		if (!capture) throw new Error("Expected a persisted capture");
		const result = await prepareBashOutput(
			output,
			"printf fixture",
			7,
			null,
			artifacts,
		);
		expect(result.text).toContain("last");
		expect(result.text).toContain("Command exited with code 7");
		expect(result.text).toContain(`Full output: ${capture}`);
		expect(result.text).not.toContain("local://");
		expect(result.details?.artifactId).toBeUndefined();
		expect(result.details?.fullOutputPath).toBe(capture);
		expect(readFileSync(capture, "utf8")).toBe("first\nsecond\nlast\n");
		const command = await createBashTool(artifacts).execute(
			{ command: "printf '%s\\n' {1..2500}" },
			{ cwd: root },
		);
		if (typeof command === "string") throw new Error("Expected a tool result");
		expect(command.isError).toBe(false);
		expect(command.details?.exitCode).toBe(0);
		expect(command.details?.status).toBe("completed");
		expect(command.content).toContain("2500");
		expect(command.content).not.toContain("local://");
		const fullPath = command.details?.fullOutputPath;
		if (typeof fullPath !== "string")
			throw new Error("Expected command capture");
		commandCapture = fullPath;
		expect(command.content).toContain(`Full output: ${fullPath}`);
		expect(readFileSync(fullPath, "utf8")).toContain("1\n2\n3\n");
	} finally {
		await output.closeTempFile();
		if (capture) rmSync(capture, { force: true });
		if (commandCapture) rmSync(commandCapture, { force: true });
		artifacts = undefined;
		rmSync(root, { recursive: true, force: true });
	}
});
