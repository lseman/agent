import { expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import { createHubMessageBus } from "../../../features/delegation/hub.ts";
import { createHubTool } from "../../../features/hub/hub-tool.ts";

function setup() {
	const bus = createHubMessageBus();
	for (const id of ["sender", "receiver", "other"])
		bus.register(id, {
			id,
			agent: "general",
			task: "coordinate",
			status: "running",
		});
	return bus;
}

test("peer wait receives replies to the caller without reading other inboxes", async () => {
	const bus = setup();
	const tool = createHubTool({ bus, agentId: "receiver" });
	let settled = false;
	const waiting = Promise.resolve(
		tool.execute({ op: "wait", handles: ["sender"], timeout_ms: 2000 }, {}),
	).then(result => {
		settled = true;
		return result;
	});
	bus.send("sender", "other", "private message");
	bus.send("other", "receiver", "unrelated sender");
	await Promise.resolve();
	expect(settled).toBe(false);
	bus.send("sender", "receiver", "requested reply");
	const result = await waiting;
	expect(result).toContain("requested reply");
	expect(result).not.toContain("private message");
	expect(result).not.toContain("unrelated sender");
	expect(bus.inbox("other").map(message => message.body)).toEqual([
		"private message",
	]);
});

for (const ending of [
	"message",
	"timeout",
	"abort",
	"reset",
	"unregister",
	"complete",
] as const) {
	test(`peer wait releases its abort listener after ${ending}`, async () => {
		const bus = setup();
		const controller = new AbortController();
		const reason = new Error("Interrupted");
		const waiting = bus.wait(["sender"], ending === "timeout" ? 0 : 60000, {
			recipient: "receiver",
			signal: controller.signal,
		});
		const result = waiting.catch(error => error);
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
		if (ending === "message") bus.send("sender", "receiver", "reply");
		if (ending === "abort") controller.abort(reason);
		if (ending === "reset") bus.reset();
		if (ending === "unregister") bus.unregister("receiver");
		if (ending === "complete") bus.complete("sender", "completed");
		const outcome = await result;
		if (ending === "abort") expect(outcome).toBe(reason);
		else expect(Array.isArray(outcome)).toBe(true);
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	});
}

test("peer tool cancellation returns an error and leaves later messages available", async () => {
	const bus = setup();
	const controller = new AbortController();
	const tool = createHubTool({ bus, agentId: "receiver" });
	const waiting = tool.execute(
		{ op: "wait", handles: ["sender"], timeout_ms: 60000 },
		{ signal: controller.signal },
	);
	controller.abort();
	expect(await waiting).toMatchObject({
		isError: true,
		content: "Peer wait aborted.",
	});
	bus.send("sender", "receiver", "later reply");
	expect(bus.inbox("receiver").map(message => message.body)).toEqual([
		"later reply",
	]);
});

test("settled peer waits do not leave deadlines holding a standalone process open", async () => {
	const modulePath = new URL(
		"../../../features/delegation/hub.ts",
		import.meta.url,
	).pathname;
	const source = `import { createHubMessageBus } from ${JSON.stringify(modulePath)};
for (const ending of ["message", "abort", "reset", "unregister", "complete"]) {
 const bus = createHubMessageBus();
 for (const id of ["sender", "receiver"]) bus.register(id, {id, agent:"general", task:"wait", status:"running"});
 const controller = new AbortController();
 const waiting = bus.wait(["sender"], 60000, {recipient:"receiver", signal:controller.signal}).catch(() => []);
 if (ending === "message") bus.send("sender", "receiver", "reply");
 if (ending === "abort") controller.abort();
 if (ending === "reset") bus.reset();
 if (ending === "unregister") bus.unregister("receiver");
 if (ending === "complete") bus.complete("sender", "completed");
 await waiting;
}
console.log("settled");`;
	const child = Bun.spawn([process.execPath, "-e", source], {
		stdout: "pipe",
		stderr: "pipe",
	});
	let timedOut = false;
	const deadline = setTimeout(() => {
		timedOut = true;
		child.kill("SIGKILL");
	}, 2000);
	try {
		expect(await child.exited).toBe(0);
		expect(timedOut).toBe(false);
		expect(await new Response(child.stdout).text()).toContain("settled");
	} finally {
		clearTimeout(deadline);
		child.kill();
	}
});
