import type { MinimizeResult } from "@logician/log-natives";
import type { ArtifactManager } from "../../resources/artifact-manager.ts";
import { minimizeBashOutput } from "../../utilities/minimize.ts";
import {
	DEFAULT_MAX_BYTES,
	formatSize,
	type OutputAccumulator,
	type TruncationResult,
} from "../../utilities/truncate.ts";

export interface BashDetails {
	truncation?: {
		truncated: boolean;
		totalLines: number;
		totalBytes: number;
		outputLines: number;
		outputBytes: number;
		lastLinePartial?: boolean;
		truncatedBy?: "lines" | "bytes";
		maxLines: number;
		maxBytes: number;
	};
	fullOutputPath?: string;
	taskId?: string;
	pid?: number | null;
	logFilePath?: string;
	status?: string;
	[key: string]: unknown;
}

/** Flush, minimize, retain originals, and format one completed capture. */
export async function prepareBashOutput(
	output: OutputAccumulator,
	command: string,
	code: number | null,
	signal: string | null,
	artifacts?: ArtifactManager,
) {
	// Flush the capture to disk (if any) before reading the full
	// text, so minimization sees a complete buffer.
	await output.closeTempFile();
	// Minimize chatty output (e.g. cargo test) before snapshotting.
	// The full original is persisted as an artifact and the
	// minimized replacement takes its place in the tool result.
	let minimizedNote: string | undefined;
	if (code !== null) {
		const fullText = await output.getFullText();
		const minimized = fullText
			? await minimizeBashOutput(command, fullText, code)
			: null;
		if (minimized) {
			const originalArtifactId = await saveMinimizedOriginal(
				minimized.originalText,
				artifacts,
			);
			if (originalArtifactId) {
				output.replaceContent(minimized.text);
				minimizedNote = minimizedNoteText(minimized, originalArtifactId);
			}
		}
	}
	const snapshot = output.snapshot({ persistIfTruncated: true });

	// Save truncated output to artifact if available
	let artifactId: string | undefined;
	let retentionError: string | undefined;
	if (snapshot.fullOutputPath && snapshot.truncation.truncated) {
		const retention = await saveTruncatedOutput(
			snapshot.fullOutputPath,
			artifacts,
		);
		artifactId = retention.id;
		retentionError = retention.error;
		if (artifactId) {
			const retainedPath = await artifacts?.getPath(artifactId);
			if (retainedPath) {
				snapshot.fullOutputPath = retainedPath;
				await output.removeTempFile().catch(() => {});
			}
		}
	}
	const { text, details } = formatOutput(
		snapshot,
		code,
		signal,
		output.getLastLineBytes(),
		artifactId,
	);
	return {
		text: retentionError
			? `${text}\n\n[Artifact retention failed: ${retentionError}]`
			: text,
		details: retentionError ? { ...details, retentionError } : details,
		minimizedNote,
	};
}

/** Save truncated output to artifact storage and return the artifact ID. */
async function saveTruncatedOutput(
	fullOutputPath: string,
	manager?: ArtifactManager,
): Promise<{ id?: string; error?: string }> {
	if (!manager) return {};
	try {
		return { id: await manager.saveFile(fullOutputPath, "bash") };
	} catch (error) {
		return { error: String(error) };
	}
}

/**
 * Persist the full original output before the minimizer replaces it, so the
 * model can still retrieve it. Returns the artifact ID, or null when no
 * artifact manager is available or the save fails.
 */
async function saveMinimizedOriginal(
	originalText: string,
	artifacts?: ArtifactManager,
): Promise<string | null> {
	if (!artifacts || !originalText) return null;
	try {
		return await artifacts.save(originalText, "bash");
	} catch {
		return null;
	}
}

/**
 * One-line notice appended to a minimized tool result, pointing the model at
 * the persisted original output.
 */
function minimizedNoteText(
	result: MinimizeResult,
	artifactId: string | null,
): string {
	const original = formatSize(result.inputBytes);
	const minimized = formatSize(result.outputBytes);
	const ref = artifactId ? ` Full output: local://${artifactId}.` : "";
	return `[minimized by ${result.filter} filter: ${original} → ${minimized}.${ref}]`;
}

function formatOutput(
	snapshot: {
		content: string;
		truncation: TruncationResult;
		fullOutputPath?: string;
	},
	code: number | null,
	signal: string | null,
	lastLineBytes = 0,
	artifactId?: string,
): { text: string; details: BashDetails | undefined } {
	const truncation = snapshot.truncation;
	const emptyText = "(no output)";
	let text = snapshot.content || emptyText;
	let details: BashDetails | undefined;

	if (truncation.truncated) {
		const startLine = truncation.totalLines - truncation.outputLines + 1;
		const endLine = truncation.totalLines;
		const displayPath = artifactId
			? `local://${artifactId}`
			: snapshot.fullOutputPath;

		const notices: string[] = [];
		if (truncation.lastLinePartial) {
			notices.push(
				`Showing last ${formatSize(truncation.outputBytes)} of line ${endLine} (line is ${formatSize(lastLineBytes)}). Full output: ${displayPath}`,
			);
		} else if (truncation.truncatedBy === "lines") {
			notices.push(
				`Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. Full output: ${displayPath}`,
			);
		} else {
			notices.push(
				`Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). Full output: ${displayPath}`,
			);
		}

		text += `\n\n[${notices.join(". ")}]`;
		details = {
			truncation: {
				truncated: true,
				totalLines: truncation.totalLines,
				totalBytes: truncation.totalBytes,
				outputLines: truncation.outputLines,
				outputBytes: truncation.outputBytes,
				lastLinePartial: truncation.lastLinePartial,
				truncatedBy: truncation.truncatedBy ?? undefined,
				maxLines: truncation.maxLines,
				maxBytes: truncation.maxBytes,
			},
			fullOutputPath: snapshot.fullOutputPath,
			artifactId,
			...(artifactId
				? {
						resource: {
							uri: `local://${artifactId}`,
							mimeType: "text/plain",
							size: truncation.totalBytes,
						},
					}
				: {}),
		};
	}

	if (code !== 0 && code !== null) {
		text = appendStatus(text, `Command exited with code ${code}`);
	} else if (code === null && signal) {
		text = appendStatus(text, `Command terminated by signal ${signal}`);
	}

	return { text, details };
}

export function appendStatus(text: string, status: string): string {
	return `${text ? `${text}\n\n` : ""}${status}`;
}
