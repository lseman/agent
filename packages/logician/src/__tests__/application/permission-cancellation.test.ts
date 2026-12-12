import { expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import type { RuntimeEvent } from "../../engine/contracts/events.ts";
import { InteractionGateway } from "../../features/interactions/interaction-gateway.ts";

const request = { toolName: "bash", toolCallId: "call", args: {} };

test("permission cancellation removes listeners, notifies once, and rejects late grants", async () => {
	const controller = new AbortController();
	const events: RuntimeEvent[] = [];
	const gateway = new InteractionGateway({
		mode: "ask",
		emit: event => {
			events.push(event);
		},
	});
	const pending = gateway.requestPermission(request, controller.signal);
	controller.abort();
	gateway.denyPending();
	expect(await pending).toBe("deny");
	expect(events.map(event => event.type)).toEqual([
		"permission_request",
		"permission_cancelled",
	]);
	expect(gateway.respondToPermission("call", "always")).toBe(false);
	expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	const before = events.length;
	expect(await gateway.requestPermission(request, controller.signal)).toBe(
		"deny",
	);
	expect(events).toHaveLength(before);
});

test("permission answers release listeners and overlapping IDs fail closed", async () => {
	const controller = new AbortController();
	const events: RuntimeEvent[] = [];
	const gateway = new InteractionGateway({
		mode: "ask",
		emit: event => {
			events.push(event);
		},
	});
	const previous = gateway.requestPermission(request, controller.signal);
	const current = gateway.requestPermission(request);
	expect(await current).toBe("deny");
	expect(gateway.respondToPermission("call", "allow")).toBe(true);
	expect(await previous).toBe("allow");
	expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	const denied = gateway.requestPermission(request, controller.signal);
	gateway.respondToPermission("call", "deny");
	expect(await denied).toBe("deny");
	expect(
		events.filter(event => event.type === "permission_cancelled"),
	).toHaveLength(0);
	expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});

test("permission publication failure releases its waiter and listener", async () => {
	const controller = new AbortController();
	const gateway = new InteractionGateway({
		mode: "ask",
		emit: () => {
			throw new Error("publication failed");
		},
	});
	await expect(
		gateway.requestPermission(request, controller.signal),
	).rejects.toThrow("publication failed");
	expect(gateway.respondToPermission("call", "always")).toBe(false);
	expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});

test("invalid permission replies preserve the pending resolver for a valid answer", async () => {
	const controller = new AbortController();
	const gateway = new InteractionGateway({ mode: "ask", emit: () => {} });
	const pending = gateway.requestPermission(request, controller.signal);
	for (const decision of [undefined, null, true, "yes", "ALLOW", {}]) {
		expect(gateway.respondToPermission("call", decision as never)).toBe(false);
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
	}
	expect(gateway.respondToPermission("call", "deny")).toBe(true);
	expect(await pending).toBe("deny");
	expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});

test("invalid permission modes preserve policy and emit no success notice", () => {
	const events: RuntimeEvent[] = [];
	const gateway = new InteractionGateway({
		mode: "ask",
		emit: event => events.push(event),
	});
	for (const mode of [null, true, "missing", "", "acceptall"]) {
		expect(() => gateway.setMode(mode as never)).toThrow(
			"Invalid permission mode",
		);
		expect(gateway.mode).toBe("ask");
		expect(
			() => new InteractionGateway({ mode: mode as never, emit: () => {} }),
		).toThrow("Invalid permission mode");
	}
	expect(events).toHaveLength(0);
	gateway.setMode("plan");
	expect(gateway.mode).toBe("plan");
	expect(events).toHaveLength(1);
});
