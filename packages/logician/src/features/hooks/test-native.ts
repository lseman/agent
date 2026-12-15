import path from "node:path";
import { record } from "../../engine/extensions/reducers.ts";
import { ExtensionRunner } from "../../engine/extensions/runner.ts";
import type { ExtensionEventType } from "../../engine/extensions/types.ts";
import { hookDiagnostics } from "../../engine/hooks/diagnostics.ts";

import { nativeFixtureEvents } from "./examples.ts";

/** Explicitly loads one factory; does not create an agent session or tool registry. */
export async function testNativeHook(
	file: string,
	event: string,
	fixture: Record<string, unknown>,
	cwd: string,
	id?: string,
): Promise<string> {
	if (!nativeFixtureEvents.includes(event))
		throw new Error(
			`Native fixture event must be one of: ${nativeFixtureEvents.join(", ")}`,
		);
	if (
		(event === "tool_call" || event === "tool_result") &&
		(typeof fixture.toolName !== "string" ||
			typeof fixture.toolCallId !== "string" ||
			!record(fixture.input))
	)
		throw new Error("Tool fixture needs toolName, toolCallId, and input");
	if (
		event === "tool_result" &&
		(typeof fixture.content !== "string" ||
			typeof fixture.isError !== "boolean")
	)
		throw new Error("tool_result fixture needs content and isError");
	const errors: string[] = [];
	const notifications: string[] = [];
	const source = path.resolve(cwd, file);
	const prefix = `hook-test:${source}:`;
	const entriesForTest = () =>
		hookDiagnostics
			.list()
			.filter(entry => entry.source === source && entry.id.startsWith(prefix));
	if (entriesForTest().length)
		throw new Error("Another fixture runner already owns this factory.");
	const cursor = hookDiagnostics.cursor;
	const runner = new ExtensionRunner({
		cwd,
		sessionId: "hook-test",
		notify: (message, type) => {
			if (type === "error") errors.push(message);
			else notifications.push(message);
		},
	});
	try {
		await runner.load([
			{ path: path.resolve(cwd, file), name: "hook-test", source: "path" },
		]);
		if (errors.length) throw new Error(errors.join("\n"));
		if (!runner.hasHandlers(event as ExtensionEventType))
			throw new Error(`No ${event} handlers in ${file}`);
		if (id) {
			const entries = entriesForTest();
			const selected = entries.find(
				entry =>
					entry.event === event &&
					(entry.id === id || entry.id === `${prefix + id}:${event}`),
			);
			if (!selected) throw new Error(`Unknown hook for ${event}: ${id}`);
			for (const entry of entries)
				hookDiagnostics.setEnabled(entry.id, entry === selected);
		}
		const result = await runner.emit({
			...fixture,
			type: event as ExtensionEventType,
			context: {
				...(record(fixture.context) ? fixture.context : {}),
				cwd,
				sessionId: "hook-test",
			},
		});
		if (errors.length) throw new Error(errors.join("\n"));
		return JSON.stringify(
			{
				result: result ?? null,
				notifications,
				hooks: entriesForTest(),
				trace: hookDiagnostics
					.trace()
					.filter(
						item =>
							item.sequence > cursor &&
							item.id.startsWith(prefix) &&
							item.source === source,
					),
			},
			null,
			2,
		);
	} finally {
		runner.destroy();
	}
}
