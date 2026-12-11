import type { ToolResource } from "@logician/log-core";
import {
	type ArtifactSource,
	resolveArtifactManager,
} from "./artifact-manager.ts";

/** Retain text through the existing artifact store; callers choose preview limits. */
export async function retainToolOutput(
	source: ArtifactSource | undefined,
	content: string,
	toolName: string,
): Promise<ToolResource | undefined> {
	const artifacts = resolveArtifactManager(source);
	if (!artifacts) return undefined;
	const id = await artifacts.save(content, toolName);
	return {
		uri: `local://${id}`,
		mimeType: "text/plain",
		size: Buffer.byteLength(content, "utf8"),
	};
}
