import { expect, test } from "bun:test";
import { createHubMessageBus } from "../../../features/delegation/hub.ts";
import { createHubTool } from "../../../features/hub/hub-tool.ts";
import { defaultHub } from "../../../features/hub/process-manager.ts";

test("peer-only hub exposes coordination and rejects process operations directly", async () => {
	const bus = createHubMessageBus();
	bus.register("sender", {
		id: "sender",
		agent: "explorer",
		task: "inspect",
		status: "running",
	});
	bus.register("receiver", {
		id: "receiver",
		agent: "general",
		task: "integrate",
		status: "running",
	});
	const tool = createHubTool({ bus, agentId: "sender" });
	const properties = tool.parameters.properties as Record<
		string,
		{ enum?: string[] }
	>;
	expect(properties.op?.enum).toEqual(["send", "wait", "jobs", "inbox"]);
	expect(properties).not.toHaveProperty("application");
	expect(properties).not.toHaveProperty("name");
	for (const op of [
		"start",
		"stop",
		"restart",
		"logs",
		"ps",
		"describe",
		"send",
		"wait",
	]) {
		expect(
			await tool.execute(
				{ op, name: "server", application: process.execPath },
				{},
			),
		).toMatchObject({
			isError: true,
			content: "Named process operations are unavailable to this agent.",
		});
	}
	expect(
		await tool.execute(
			{ op: "send", to: "receiver", body: "Found the module" },
			{},
		),
	).toBe("Message sent to receiver.");
	expect(bus.inbox("receiver").map(message => message.body)).toEqual([
		"Found the module",
	]);
});

test("process-only hub omits peer parameters and rejects peer requests", async () => {
	const tool = createHubTool({ manager: defaultHub });
	const properties = tool.parameters.properties as Record<string, unknown>;
	for (const field of ["to", "body", "meta", "handles", "timeout_ms"])
		expect(properties).not.toHaveProperty(field);
	expect(properties).toHaveProperty("application");
	expect(tool.promptGuidelines?.join("\n")).not.toContain("peer");
	expect(tool.description).not.toContain("peer");
	for (const args of [
		{ op: "send", to: "someone", body: "message" },
		{ op: "wait", handles: ["someone"] },
		{ op: "jobs" },
		{ op: "inbox" },
	])
		expect(await tool.execute(args, {})).toMatchObject({
			isError: true,
			content: "Peer coordination is unavailable to this agent.",
		});
});
