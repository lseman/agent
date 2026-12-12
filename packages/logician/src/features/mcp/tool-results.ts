import type { ToolResult } from "../../engine/index.ts";

/** Preserve protocol error state and machine-readable output across the tool seam. */
export function normalizeMcpToolResult(result: unknown): ToolResult {
	const record =
		result && typeof result === "object"
			? (result as Record<string, unknown>)
			: undefined;
	const isError = record?.isError === true;
	let text: string;
	if (Array.isArray(record?.content))
		text = record.content.map(formatContentItem).filter(Boolean).join("\n");
	else text = record ? JSON.stringify(record) : String(result ?? "");
	const hasStructured =
		record !== undefined && Object.hasOwn(record, "structuredContent");
	if (hasStructured) {
		const structured = JSON.stringify(record.structuredContent);
		if (structured !== undefined && !text.trim()) text = structured;
		else if (
			structured !== undefined &&
			text.trim() !== structured &&
			Array.isArray(record?.content)
		)
			text += `\n\nStructured result: ${structured}`;
	}
	if (!text && isError) text = "MCP tool returned an error without details.";
	return {
		content: isError ? `Error: ${text}` : text,
		isError,
		...(hasStructured
			? { details: { structuredContent: record?.structuredContent } }
			: {}),
	};
}

/** Compatibility helper for consumers that need only the textual projection. */
export function formatMcpToolResult(result: unknown): string {
	return normalizeMcpToolResult(result).content;
}

function formatContentItem(item: unknown): string {
	if (!item || typeof item !== "object") return String(item ?? "");
	const record = item as Record<string, unknown>;
	if (typeof record.text === "string") return record.text;
	if (typeof record.data === "string") return record.data;
	return JSON.stringify(record);
}
