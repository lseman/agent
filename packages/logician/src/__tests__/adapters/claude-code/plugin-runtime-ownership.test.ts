import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPluginRuntime } from "../../../adapters/claude-code/runtime.ts";

test("bound plugin operations snapshot environments and settings across interleaved runtimes", async () => {
	const root = await mkdtemp(join(tmpdir(), "logician-plugin-ownership-"));
	const fixture = async (name: string) => {
		const home = join(root, name);
		const config = join(home, ".claude");
		const cwd = join(home, "project");
		await mkdir(config, { recursive: true });
		await mkdir(cwd);
		await writeFile(
			join(config, "settings.json"),
			JSON.stringify({
				hooks: {
					UserPromptSubmit: [
						{
							hooks: [
								{
									type: "command",
									command: `printf '{"additionalContext":"%s"}' "$LOGICIAN_TEST_RUNTIME"`,
								},
							],
						},
					],
				},
			}),
		);
		const env = {
			HOME: home,
			CLAUDE_CONFIG_DIR: config,
			CLAUDE_CODE_PLUGIN_CACHE_DIR: join(home, "plugins"),
			LOGICIAN_TEST_RUNTIME: name,
		};
		const runtime = createPluginRuntime(env);
		env.LOGICIAN_TEST_RUNTIME = "changed-after-construction";
		return { runtime, cwd };
	};
	try {
		const first = await fixture("first");
		const second = await fixture("second");
		const invoke = (value: typeof first) =>
			value.runtime.hook("UserPromptSubmit", {
				cwd: value.cwd,
				prompt: "hello",
				session_id: "ownership-test",
			});
		const [a, b] = await Promise.all([invoke(first), invoke(second)]);
		expect(a.additional_contexts).toEqual(["first"]);
		expect(b.additional_contexts).toEqual(["second"]);
		expect((await invoke(first)).additional_contexts).toEqual(["first"]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
