import { expect, test } from "bun:test";
import {
	encodeHeaderValue,
	modernHeaders,
	parameterHeaders,
} from "../../../features/mcp/http-headers.ts";

test("header values preserve safe text and encode Unicode, control bytes, padding, and sentinel literals", () => {
	for (const value of ["plain", "us-west1", "two words", "a\tb", ""])
		expect(encodeHeaderValue(value)).toBe(value);
	for (const value of [
		"世界",
		" padded ",
		"a\r\nb",
		"=?base64?literal?=",
		"\tstart",
	])
		expect(encodeHeaderValue(value)).toBe(
			`=?base64?${Buffer.from(value).toString("base64")}?=`,
		);
});

test("header extraction follows exact own-property paths and retains false and zero", () => {
	const parameters = parameterHeaders({
		type: "object",
		properties: {
			routing: {
				type: "object",
				properties: {
					region: { type: "string", "x-mcp-header": "Region" },
					enabled: { type: "boolean", "x-mcp-header": "Enabled" },
					limit: { type: "integer", "x-mcp-header": "Limit" },
					missing: { type: "string", "x-mcp-header": "Missing" },
					empty: { type: "string", "x-mcp-header": "Empty" },
				},
			},
		},
	});
	const request = {
		jsonrpc: "2.0" as const,
		id: 1,
		method: "tools/call",
		params: {
			name: "世界",
			arguments: {
				routing: { region: "padded ", enabled: false, limit: 0, empty: null },
			},
		},
	};
	expect(modernHeaders(request, "2026-07-28", parameters)).toEqual({
		"MCP-Protocol-Version": "2026-07-28",
		"Mcp-Method": "tools/call",
		"Mcp-Name": encodeHeaderValue("世界"),
		"Mcp-Param-Region": encodeHeaderValue("padded "),
		"Mcp-Param-Enabled": "false",
		"Mcp-Param-Limit": "0",
	});
	request.params.arguments.routing.limit = Number.MAX_SAFE_INTEGER + 1;
	expect(() => modernHeaders(request, "2026-07-28", parameters)).toThrow(
		"Invalid value",
	);
});

test("invalid annotations are rejected rather than ambiguously mirrored", () => {
	for (const schema of [
		{ type: "string", "x-mcp-header": "Root" },
		{ properties: { a: { type: "number", "x-mcp-header": "Float" } } },
		{ properties: { a: { type: "string", "x-mcp-header": "bad\r\nname" } } },
		{ properties: { a: { type: "string", "x-mcp-header": "" } } },
		{
			properties: {
				a: { type: "string", "x-mcp-header": "Same" },
				b: { type: "string", "x-mcp-header": "same" },
			},
		},
		{
			properties: {
				a: { anyOf: [{ type: "string", "x-mcp-header": "Choice" }] },
			},
		},
		{
			properties: { a: { items: { type: "string", "x-mcp-header": "Item" } } },
		},
		{ $defs: { a: { type: "string", "x-mcp-header": "Ref" } } },
	])
		expect(() => parameterHeaders(schema)).toThrow("Invalid");
});
