import { expect, test } from "bun:test";
import {
	createMcpClient,
	formatMcpToolResult,
} from "../../../features/mcp/client.ts";
import { MODERN_MCP_VERSION } from "../../../features/mcp/protocol.ts";

function serverScript(handler: string): string {
	return `let buffer="";const methods=[];let initializations=0;
 process.stdin.setEncoding("utf8");
 process.stdin.on("data",chunk=>{buffer+=chunk;let at;
 while((at=buffer.indexOf("\\n"))>=0){const line=buffer.slice(0,at);buffer=buffer.slice(at+1);if(!line)continue;
 const rpc=JSON.parse(line);methods.push(rpc.method);
 const send=result=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:rpc.id,result})+"\\n");
 const error=(code,message)=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:rpc.id,error:{code,message}})+"\\n");
 ${handler}
 }});`;
}

test("modern stdio probes once and sends request metadata without a legacy handshake", async () => {
	const script = serverScript(`
 if(rpc.id!==undefined && rpc.params?._meta?.["io.modelcontextprotocol/protocolVersion"]!=="${MODERN_MCP_VERSION}"){error(-32022,"missing metadata");continue;}
 if(rpc.method==="server/discover")send({supportedVersions:["${MODERN_MCP_VERSION}"],capabilities:{tools:{}}});
 if(rpc.method==="tools/list")send({tools:[{name:"verify",inputSchema:{type:"object"}}]});
 if(rpc.method==="tools/call")send({content:[{type:"text",text:JSON.stringify(methods)}]});
 `);
	const client = createMcpClient(
		"modern-stdio",
		{ command: process.execPath, args: ["-e", script], timeout: 1 },
		process.cwd(),
	);
	try {
		await Promise.all([client.initialize(), client.initialize()]);
		expect((await client.listTools())[0]?.name).toBe("verify");
		const result = await client.callTool("verify", {});
		expect(JSON.parse(formatMcpToolResult(result))).toEqual([
			"server/discover",
			"tools/list",
			"tools/call",
		]);
	} finally {
		client.close();
	}
});

test("legacy stdio falls back on method-not-found and does not duplicate process initialization", async () => {
	const script = serverScript(`
 if(rpc.method==="server/discover")error(-32601,"unknown method");
 if(rpc.method==="initialize"){initializations++;send({protocolVersion:"2025-03-26"});}
 if(rpc.method==="tools/list")send({tools:[{name:"legacy_"+initializations,inputSchema:{type:"object"}}]});
 if(rpc.method==="tools/call")send({content:[{type:"text",text:JSON.stringify({methods,params:rpc.params})}]});
 `);
	const client = createMcpClient(
		"legacy-stdio",
		{ command: process.execPath, args: ["-e", script], timeout: 1 },
		process.cwd(),
	);
	try {
		await Promise.all([client.initialize(), client.initialize()]);
		expect((await client.listTools())[0]?.name).toBe("legacy_1");
		const result = JSON.parse(
			formatMcpToolResult(await client.callTool("check", {})),
		);
		expect(result.methods).toEqual([
			"server/discover",
			"initialize",
			"notifications/initialized",
			"tools/list",
			"tools/call",
		]);
		expect(result.params._meta).toBeUndefined();
	} finally {
		client.close();
	}
});

test("spawn failures reject pending setup and shutdown prevents spawning", async () => {
	const missing = createMcpClient(
		"missing",
		{
			command: "/no-such-logician-mcp-command",
			protocol: "legacy",
			timeout: 1,
		},
		process.cwd(),
	);
	try {
		await expect(missing.initialize()).rejects.toThrow("ENOENT");
	} finally {
		missing.close();
	}
	const closed = createMcpClient(
		"closed",
		{ command: process.execPath, args: ["-e", "process.exit(42)"], timeout: 1 },
		process.cwd(),
	);
	closed.close();
	await expect(closed.initialize()).rejects.toThrow("closed");
});

test("server exit settles the current request and rejects later work immediately", async () => {
	const script = serverScript(
		`if(rpc.method==="initialize")send({protocolVersion:"2025-11-25"});if(rpc.method==="tools/call")process.exit(0);`,
	);
	const client = createMcpClient(
		"exit",
		{
			command: process.execPath,
			args: ["-e", script],
			protocol: "legacy",
			timeout: 1,
		},
		process.cwd(),
	);
	try {
		await client.initialize();
		await expect(client.callTool("exit", {})).rejects.toThrow("exited");
		await expect(client.callTool("after", {})).rejects.toThrow("exited");
	} finally {
		client.close();
	}
});
