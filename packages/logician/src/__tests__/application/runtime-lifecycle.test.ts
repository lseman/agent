import { describe, expect, test } from "bun:test";
import {
	RuntimeLifecycle,
	type RuntimeLifecycleDependencies,
} from "../../application/lifecycle/runtime-lifecycle.ts";

function createLifecycle(
	overrides: Partial<RuntimeLifecycleDependencies> = {},
) {
	const calls: string[] = [];
	const record = (name: string) => () => {
		calls.push(name);
	};
	const recordAsync = (name: string) => async () => {
		calls.push(name);
	};
	const dependencies: RuntimeLifecycleDependencies = {
		cancel: recordAsync("cancel"),
		resetTurns: record("reset-turns"),
		dropSession: record("drop-session"),
		clearSession: record("clear-session"),
		resetIdentity: record("reset-identity"),
		endPluginSession: async reason => {
			calls.push(`end:${reason}`);
		},
		resetPlugin: options => calls.push(`reset-plugin:${options?.clearResult}`),
		refreshPluginContext: record("refresh-context"),
		resetInjectedContext: record("reset-injected"),
		resetDiscoveredResources: record("reset-resources"),
		injectSkills: recordAsync("skills"),
		injectPrompts: recordAsync("prompts"),
		reloadExtensions: recordAsync("extensions-reload"),
		reportExtensionError: record("extension-error"),
		extensionsReady: recordAsync("extensions-ready"),
		ensurePluginsStarted: recordAsync("plugins-started"),
		ensureSession: record("ensure-session"),
		loadMcp: recordAsync("mcp"),
		reportMcpError: record("mcp-error"),
		closeResources: [recordAsync("resources-closed")],
		resetActivity: record("reset-activity"),
		publishUsage: record("publish-usage"),
		emitTurnEnd: id => calls.push(`turn-end:${id}`),
	};
	return {
		lifecycle: new RuntimeLifecycle({ ...dependencies, ...overrides }),
		calls,
	};
}

describe("RuntimeLifecycle", () => {
	test("reload preserves the required teardown and discovery order", async () => {
		const state = createLifecycle();
		await state.lifecycle.reload();
		expect(state.calls).toEqual([
			"cancel",
			"reset-turns",
			"drop-session",
			"reset-identity",
			"reset-resources",
			"reset-plugin:true",
			"skills",
			"prompts",
			"extensions-reload",
			"mcp",
			"turn-end:reload",
		]);
	});

	test("shutdown settles hooks before closing resources", async () => {
		const state = createLifecycle();
		await state.lifecycle.stop();
		expect(state.calls).toEqual([
			"cancel",
			"end:shutdown",
			"resources-closed",
			"reset-turns",
		]);
	});
});

test("reload waits for cancellation before dropping the old session", async () => {
	const cancellation = Promise.withResolvers<void>();
	const state = createLifecycle({ cancel: () => cancellation.promise });
	const reloading = state.lifecycle.reload();
	await Promise.resolve();
	expect(state.calls).toEqual([]);
	cancellation.resolve();
	await reloading;
	expect(state.calls[0]).toBe("reset-turns");
});

test("shutdown is shared and still releases resources after a hook failure", async () => {
	const cancellation = Promise.withResolvers<void>();
	const failure = new Error("shutdown hook failed");
	const state = createLifecycle({
		cancel: () => cancellation.promise,
		endPluginSession: async () => {
			throw failure;
		},
	});
	const stopping = state.lifecycle.stop();
	expect(state.lifecycle.stop()).toBe(stopping);
	await Promise.resolve();
	expect(state.calls).toEqual([]);
	cancellation.resolve();
	await expect(stopping).rejects.toBe(failure);
	expect(state.calls).toEqual(["resources-closed", "reset-turns"]);
});

test("late initialization cannot create a new session after shutdown", async () => {
	const extensions = Promise.withResolvers<void>();
	const state = createLifecycle({ extensionsReady: () => extensions.promise });
	const initialization = state.lifecycle.initialize();
	await state.lifecycle.stop();
	extensions.resolve();
	await initialization;
	expect(state.calls).not.toContain("plugins-started");
	expect(state.calls).not.toContain("ensure-session");
	expect(state.calls).not.toContain("mcp");
});

test("shutdown attempts each resource in order and retains every failure", async () => {
	const first = new Error("resource close failed");
	const second = new Error("checkpoint flush failed");
	const release = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	const resources: string[] = [];
	const state = createLifecycle({
		closeResources: [
			() => {
				resources.push("first");
				throw first;
			},
			async () => {
				resources.push("flush-start");
				entered.resolve();
				await release.promise;
				resources.push("flush-end");
				throw second;
			},
			() => {
				resources.push("kernel-stop");
			},
		],
	});
	const stopping = state.lifecycle.stop();
	await entered.promise;
	expect(resources).toEqual(["first", "flush-start"]);
	expect(state.calls).not.toContain("reset-turns");
	const failure = stopping.catch(error => error);
	release.resolve();
	const result = await failure;
	expect(result).toBeInstanceOf(AggregateError);
	expect(result.errors).toEqual([first, second]);
	expect(resources).toEqual([
		"first",
		"flush-start",
		"flush-end",
		"kernel-stop",
	]);
	expect(state.calls).toEqual(["cancel", "end:shutdown", "reset-turns"]);
	expect(state.lifecycle.stop()).toBe(stopping);
});

test("shutdown invalidates a reload waiting for resource discovery", async () => {
	const reading = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	const state = createLifecycle({
		injectSkills: async () => {
			entered.resolve();
			await reading.promise;
		},
	});
	const reload = state.lifecycle.reload();
	await entered.promise;
	await state.lifecycle.stop();
	reading.resolve();
	await reload;
	expect(state.calls).not.toContain("prompts");
	expect(state.calls).not.toContain("extensions-reload");
	expect(state.calls).not.toContain("turn-end:reload");
});
