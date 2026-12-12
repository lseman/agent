import { isObject, type McpRequest } from "./protocol.ts";

export interface ParameterHeader {
	name: string;
	path: readonly string[];
	type: "string" | "integer" | "boolean";
}

/** Mirror only header-safe bytes; sentinel-looking literals must be escaped too. */
export function encodeHeaderValue(value: string): string {
	const safe = /^[\x20-\x7e\t]*$/.test(value) && value.trim() === value;
	return safe && !(value.startsWith("=?base64?") && value.endsWith("?="))
		? value
		: `=?base64?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

/** Reject annotations outside statically reachable properties, including hidden refs/compositions. */
export function parameterHeaders(
	schema: Record<string, unknown>,
): ParameterHeader[] {
	const headers: ParameterHeader[] = [];
	const names = new Set<string>();
	const visit = (value: unknown, path: string[], reachable: boolean): void => {
		if (!isObject(value)) {
			if (Array.isArray(value))
				for (const item of value) visit(item, path, false);
			return;
		}
		if (Object.hasOwn(value, "x-mcp-header")) {
			const name = value["x-mcp-header"];
			if (
				!reachable ||
				path.length === 0 ||
				typeof name !== "string" ||
				!/^[!#$%&'*+.^_`|~\da-z-]+$/i.test(name) ||
				!["string", "integer", "boolean"].includes(String(value.type)) ||
				names.has(name.toLowerCase())
			)
				throw new Error("Invalid or duplicate x-mcp-header annotation");
			names.add(name.toLowerCase());
			headers.push({ name, path, type: value.type as ParameterHeader["type"] });
		}
		for (const [key, child] of Object.entries(value)) {
			if (key === "properties" && isObject(child) && reachable) {
				for (const [property, definition] of Object.entries(child))
					visit(definition, [...path, property], true);
			} else if (key !== "x-mcp-header") visit(child, path, false);
		}
	};
	visit(schema, [], true);
	return headers;
}

export function modernHeaders(
	request: McpRequest,
	version: string,
	parameters: readonly ParameterHeader[] = [],
): Record<string, string> {
	const headers: Record<string, string> = {
		"MCP-Protocol-Version": version,
		"Mcp-Method": request.method,
	};
	const params = request.params;
	const name =
		request.method === "resources/read"
			? params?.uri
			: ["tools/call", "prompts/get"].includes(request.method)
				? params?.name
				: undefined;
	if (typeof name === "string") headers["Mcp-Name"] = encodeHeaderValue(name);
	if (request.method === "tools/call") {
		for (const header of parameters) {
			let value: unknown = params?.arguments;
			for (const property of header.path)
				value =
					isObject(value) && Object.hasOwn(value, property)
						? value[property]
						: undefined;
			if (value === undefined || value === null) continue;
			const valid =
				header.type === "integer"
					? typeof value === "number" && Number.isSafeInteger(value)
					: typeof value === header.type;
			if (!valid)
				throw new Error(
					`Invalid value for MCP header parameter ${header.path.join(".")}`,
				);
			headers[`Mcp-Param-${header.name}`] = encodeHeaderValue(String(value));
		}
	}
	return headers;
}
