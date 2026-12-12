import type { Turn } from "../../../persistence/index.ts";
import { revisionText } from "./text-utils.ts";

/** Managed turns supply an authoritative revision; legacy turns use a fingerprint. */
export function turnContentRevision(turn: Turn | undefined): string {
	if (turn?.contentRevision !== undefined) {
		return `${turn.id}/${turn.contentRevision}`;
	}

	const message = turn?.assistantMessage;
	const chunks = message?.chunks ?? [];
	const chunkRevision = chunks
		.map(chunk => {
			const tool = chunk.tool;
			const details = tool?.details;
			const childChunks = Array.isArray(details?.childChunks)
				? details.childChunks
				: [];
			const childRevision = childChunks
				.map(child =>
					[
						child.seq,
						child.type,
						child.isComplete ? 1 : 0,
						revisionText(child.contentText),
						child.tool?.status ?? "",
						revisionText(child.tool?.resultPreview),
					].join("."),
				)
				.join(",");
			return [
				chunk.seq,
				chunk.type,
				chunk.isComplete ? 1 : 0,
				revisionText(chunk.contentText),
				revisionText(tool?.result),
				revisionText(tool?.streamOutput),
				revisionText(
					typeof details?.streamTranscript === "string"
						? details.streamTranscript
						: undefined,
				),
				childRevision,
				tool?.isComplete ? 1 : 0,
			].join(":");
		})
		.join("|");
	return [turn?.id ?? "", message?.isComplete ? 1 : 0, chunkRevision].join("/");
}
