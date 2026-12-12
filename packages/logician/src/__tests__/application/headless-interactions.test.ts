import { expect, test } from "bun:test";
import type { RuntimeEvent } from "../../engine/contracts/events.ts";
import { InteractionGateway } from "../../features/interactions/interaction-gateway.ts";

test("headless requests settle without inventing approval or waiting for a nonexistent UI", async () => {
	const events: RuntimeEvent[] = [];
	const gateway = new InteractionGateway({
		mode: "ask",
		interactive: false,
		emit: event => events.push(event),
	});
	expect(
		await gateway.requestPermission({
			toolName: "remote_write",
			toolCallId: "call",
			args: {},
		}),
	).toBe("deny");
	expect(await gateway.requestQuestion({ questions: [] })).toBe(
		"__dismissed__",
	);
	expect(gateway.respondToPermission("call", "allow")).toBe(false);
	expect(events.every(event => event.type === "notice")).toBe(true);
});

test("interactive gateways retain explicit pending approval and dismissal", async () => {
	const events: RuntimeEvent[] = [];
	const gateway = new InteractionGateway({
		mode: "ask",
		emit: event => events.push(event),
	});
	const waiting = gateway.requestPermission({
		toolName: "remote_write",
		toolCallId: "call",
		args: {},
	});
	expect(events[0]?.type).toBe("permission_request");
	expect(gateway.respondToPermission("call", "allow")).toBe(true);
	expect(await waiting).toBe("allow");
	const question = gateway.requestQuestion({ questions: [] });
	gateway.denyPending();
	expect(await question).toBe("__dismissed__");
});
